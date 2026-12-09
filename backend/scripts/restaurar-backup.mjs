#!/usr/bin/env node
/**
 * Restauração de backup do IEQ.
 *
 * POR QUE EXISTE: o Postgres do Render (plano gratuito) expira em ~30 dias.
 * Quando isso acontece, o banco precisa ser recriado e o backup — copiado para
 * o bucket privado (Cloudflare R2 / Backblaze B2) — precisa ser restaurado.
 *
 * USO:
 *   node --experimental-strip-types scripts/restaurar-backup.mjs --listar
 *   node --experimental-strip-types scripts/restaurar-backup.mjs --arquivo ./backups/backup_ieq_x.sql.enc
 *   node --experimental-strip-types scripts/restaurar-backup.mjs --nuvem backups/backup_ieq_x.sql.enc
 *
 * OPÇÕES:
 *   --listar              lista os backups locais (./backups) e os da nuvem
 *   --arquivo <caminho>   arquivo .enc local (criptografado) a restaurar
 *   --nuvem <chave>       chave do objeto no bucket (ex.: backups/backup_ieq_x.sql.enc)
 *   --chave <senha>       BACKUP_ENCRYPTION_KEY (padrão: variável de ambiente)
 *   --banco <url>         DATABASE_URL de destino (padrão: variável de ambiente)
 *   --somente-descriptografar  gera o .sql e NÃO aplica no banco
 *
 * O backup é descriptografado no formato do OpenSSL (Salted__ + PBKDF2);
 * backups antigos (sha256) também são reconhecidos.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = process.argv.slice(2);

function opcao(nome) {
  const indice = args.indexOf(nome);
  if (indice === -1) return undefined;
  return args[indice + 1];
}

const temOpcao = (nome) => args.includes(nome);

const PASTA_BACKUP = process.env.BACKUP_DIR || 'backups';
const CHAVE = opcao('--chave') || process.env.BACKUP_ENCRYPTION_KEY || '';
const BANCO = opcao('--banco') || process.env.DATABASE_URL || '';
const PASTA_NUVEM = opcao('--nuvem');
const ARQUIVO_LOCAL = opcao('--arquivo');

function log(mensagem) {
  console.log(mensagem);
}

function erro(mensagem) {
  console.error(`ERRO: ${mensagem}`);
  process.exitCode = 1;
}

/** Importa o cliente S3 ( TypeScript ) com mensagem amigável em caso de falha. */
async function carregarClienteS3() {
  try {
    return await import('../src/services/s3.client.ts');
  } catch (e) {
    throw new Error(
      'Não foi possível carregar o cliente S3 (arquivo .ts). Execute com: ' +
        'node --experimental-strip-types scripts/restaurar-backup.mjs ...'
    );
  }
}

/** Descriptografa o backup (formato OpenSSL/PBKDF2 ou legado sha256). */
function descriptografar(dadosCifrados, chaveSegredo) {
  if (!chaveSegredo) {
    throw new Error('BACKUP_ENCRYPTION_KEY não informada (use --chave ou defina a variável).');
  }

  const formatoOpenSsl =
    dadosCifrados.length > 32 && dadosCifrados.subarray(0, 8).toString('ascii') === 'Salted__';

  if (formatoOpenSsl) {
    const salt = dadosCifrados.subarray(8, 16);
    const iv = dadosCifrados.subarray(16, 32);
    const ciphertext = dadosCifrados.subarray(32);
    const chave = crypto.pbkdf2Sync(chaveSegredo, salt, 10000, 32, 'sha256');
    const decipher = crypto.createDecipheriv('aes-256-cbc', chave, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  // Formato legado: chave = sha256(senha), IV nos 16 primeiros bytes
  const chave = crypto.createHash('sha256').update(chaveSegredo).digest();
  const iv = dadosCifrados.subarray(0, 16);
  const ciphertext = dadosCifrados.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', chave, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function listar() {
  log('--- Backups locais ---');
  if (existsSync(PASTA_BACKUP)) {
    const arquivos = readdirSync(PASTA_BACKUP).filter((a) => a.endsWith('.enc'));
    if (arquivos.length === 0) log('(nenhum arquivo .enc encontrado)');
    for (const arquivo of arquivos) {
      const caminho = join(PASTA_BACKUP, arquivo);
      const info = statSync(caminho);
      log(`  ${arquivo}  ${(info.size / 1024).toFixed(1)} KB  ${info.mtime.toISOString()}`);
    }
  } else {
    log(`(pasta ${PASTA_BACKUP} não existe)`);
  }

  log('--- Backups na nuvem ---');
  const { listarObjetosS3, nuvemS3Configurada, credenciaisS3DoAmbiente } = await carregarClienteS3();
  if (!nuvemS3Configurada(credenciaisS3DoAmbiente())) {
    log('(CLOUD_S3_* não configurado)');
    return;
  }
  const resultado = await listarObjetosS3('backups/');
  if (!resultado.ok) {
    log(`(falha ao listar: ${resultado.mensagem})`);
    return;
  }
  if (resultado.objetos.length === 0) log('(nenhum backup na nuvem)');
  for (const objeto of resultado.objetos) {
    log(`  ${objeto.chave}  ${(objeto.tamanho / 1024).toFixed(1)} KB  ${objeto.dataModificacao || ''}`);
  }
}

async function obterArquivoCriptografado() {
  if (ARQUIVO_LOCAL) {
    const caminho = resolve(ARQUIVO_LOCAL);
    if (!existsSync(caminho)) throw new Error(`Arquivo não encontrado: ${caminho}`);
    return caminho;
  }

  if (PASTA_NUVEM) {
    const { baixarObjetoS3, credenciaisS3DoAmbiente } = await carregarClienteS3();
    const destino = join(tmpdir(), `ieq_backup_${Date.now()}.enc`);
    const resultado = await baixarObjetoS3(PASTA_NUVEM, destino, credenciaisS3DoAmbiente());
    if (!resultado.ok) throw new Error(resultado.mensagem);
    log(`Backup baixado da nuvem: ${destino}`);
    return destino;
  }

  throw new Error('Informe --arquivo <caminho.enc> ou --nuvem <chave-no-bucket>.');
}

async function restaurar() {
  const arquivoCriptografado = await obterArquivoCriptografado();
  const dados = readFileSync(arquivoCriptografado);
  const sql = descriptografar(dados, CHAVE);

  const destinoSql = join(tmpdir(), `ieq_backup_${Date.now()}.sql`);
  writeFileSync(destinoSql, sql);
  log(`Backup descriptografado: ${destinoSql} (${(sql.length / 1024).toFixed(1)} KB)`);

  if (temOpcao('--somente-descriptografar')) {
    log('Opção --somente-descriptografar: o banco NÃO foi alterado.');
    return;
  }

  if (!BANCO) {
    erro('DATABASE_URL não informada (use --banco ou defina a variável).');
    log(`O dump está em: ${destinoSql}`);
    log(`Aplique com: psql "$DATABASE_URL" -f "${destinoSql}"`);
    return;
  }

  try {
    execFileSync('psql', [BANCO, '-v', 'ON_ERROR_STOP=1', '-f', destinoSql], { stdio: 'inherit' });
    log('✅ Backup restaurado com sucesso no banco de destino.');
  } catch (e) {
    erro(`Falha ao restaurar com psql: ${e?.message || e}`);
    log(`O dump continua disponível em: ${destinoSql}`);
    log(`Aplique manualmente com: psql "$DATABASE_URL" -f "${destinoSql}"`);
    process.exitCode = 1;
  }
}

try {
  if (temOpcao('--listar')) {
    await listar();
  } else {
    await restaurar();
  }
} catch (e) {
  erro(e?.message || String(e));
}
