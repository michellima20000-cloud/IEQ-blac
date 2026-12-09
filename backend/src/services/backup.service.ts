import crypto from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, unlinkSync, statSync, readdirSync, createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { STORAGE_CONFIG } from '../config/storage.ts';
import { CloudSyncService } from './cloudSync.service.ts';

export interface SincronizacaoNuvem {
  status: 'ENVIADO' | 'FALHA' | 'NAO_CONFIGURADO' | 'PENDENTE';
  chave?: string;
  bucket?: string;
  mensagem?: string;
  dataEnvio?: string;
}

export interface BackupRegistro {
  id: string;
  nomeArquivo: string;
  dataCriacao: Date;
  tamanhoBytes: number;
  criptografado: boolean;
  status: 'SUCESSO' | 'FALHA';
  /** Cópia do backup fora do servidor (R2/B2). */
  syncNuvem?: SincronizacaoNuvem;
}

// Horas de retenção antes de alertar o pastor (configurável via ambiente)
const TEMPO_ALERTA_HORAS = STORAGE_CONFIG.backup.alertaAposHoras || 48;

// Histórico de backups em memória para controle
let historicoBackups: BackupRegistro[] = [];

/**
 * Tabelas do sistema (modelo do Prisma -> nome da tabela).
 * Usadas no dump manual (fallback quando o pg_dump não está disponível).
 */
const TABELAS_BACKUP: Array<{ model: string; tabela: string }> = [
  { model: 'igreja', tabela: 'igrejas' },
  { model: 'configuracaoIgreja', tabela: 'configuracoes_igrejas' },
  { model: 'rede', tabela: 'redes' },
  { model: 'celula', tabela: 'celulas' },
  { model: 'membro', tabela: 'membros' },
  { model: 'visitante', tabela: 'visitantes' },
  { model: 'relatorioCelula', tabela: 'relatorios_celulas' },
  { model: 'usuario', tabela: 'usuarios' },
  { model: 'conteudoMidia', tabela: 'conteudos_midia' },
  { model: 'midiaArquivoParte', tabela: 'midia_arquivo_partes' },
  { model: 'arquivoIgreja', tabela: 'arquivos_igreja' },
  { model: 'eventoCalendario', tabela: 'eventos_calendario' },
  { model: 'logAuditoria', tabela: 'logs_auditoria' }
];

/**
 * Cabeçalho do formato "Salted__" do OpenSSL.
 * Backups novos usam PBKDF2-HMAC-SHA256 (10.000 iterações) + AES-256-CBC,
 * exatamente como `openssl enc -aes-256-cbc -pbkdf2`, para que o comando de
 * restauração documentado no README funcione de verdade.
 */
const OPENSSL_SALT_PREFIX = 'Salted__';
const PBKDF2_ITERACOES = 10000;
const PBKDF2_TAMANHO_CHAVE = 32;

/**
 * Derivação da chave no formato OpenSSL (`-pbkdf2`): PBKDF2-HMAC-SHA256.
 */
function derivarChaveOpenSsl(chaveSegredo: string, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(chaveSegredo, salt, PBKDF2_ITERACOES, PBKDF2_TAMANHO_CHAVE, 'sha256');
}

export class BackupService {
  /**
   * Criptografa dados com AES-256-CBC no formato compatível com o OpenSSL.
   *
   * Formato do arquivo:
   *   "Salted__" (8) + salt (8) + IV (16) + ciphertext
   * Restauração:
   *   openssl enc -d -aes-256-cbc -pbkdf2 -in backup.enc -out backup.sql -k "<BACKUP_ENCRYPTION_KEY>"
   */
  static criptografar(dadosBuffer: Buffer, chaveSegredo: string = STORAGE_CONFIG.backup.encryptionKey): Buffer {
    const salt = crypto.randomBytes(8);
    const chave = derivarChaveOpenSsl(chaveSegredo, salt);
    const iv = crypto.randomBytes(16);

    const cipher = crypto.createCipheriv('aes-256-cbc', chave, iv);
    const encrypted = Buffer.concat([cipher.update(dadosBuffer), cipher.final()]);

    // Retorna cabeçalho + salt + IV + texto cifrado
    return Buffer.concat([Buffer.from(OPENSSL_SALT_PREFIX, 'ascii'), salt, iv, encrypted]);
  }

  /**
   * Descriptografa dados com AES-256-CBC.
   * Aceita o formato novo (OpenSSL/PBKDF2) e o formato legado (sha256 da chave),
   * para que os backups já existentes continuem being restauráveis.
   */
  static descriptografar(dadosCifrados: Buffer, chaveSegredo: string = STORAGE_CONFIG.backup.encryptionKey): Buffer {
    const cabecalhoOpenSsl =
      dadosCifrados.length > 32 && dadosCifrados.subarray(0, 8).toString('ascii') === OPENSSL_SALT_PREFIX;

    if (cabecalhoOpenSsl) {
      const salt = dadosCifrados.subarray(8, 16);
      const iv = dadosCifrados.subarray(16, 32);
      const ciphertext = dadosCifrados.subarray(32);
      const chave = derivarChaveOpenSsl(chaveSegredo, salt);
      const decipher = crypto.createDecipheriv('aes-256-cbc', chave, iv);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    }

    // Formato legado: chave = sha256(senha), IV nos 16 primeiros bytes
    const key = crypto.createHash('sha256').update(chaveSegredo).digest();
    const iv = dadosCifrados.subarray(0, 16);
    const ciphertext = dadosCifrados.subarray(16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /**
   * Gera um dump REAL do banco.
   *
   * ATENÇÃO (memória): o dump via pg_dump é gravado direto em disco
   * (ver gerarDumpEmArquivo). Esta versão em memória é limitada a few rows
   * por tabela e NÃO usa pg_dump — usá-la com o banco inteiro estourava a
   * memória da instância (512 MB no Render) e derrubava o servidor.
   */
  static async gerarDump(): Promise<{ buffer: Buffer; formato: 'sql' | 'json' }> {
    const { prisma } = await import('../config/prisma.ts');
    const dados: Record<string, unknown[]> = {};
    const LIMITE_LINHAS = 2000;

    for (const { model, tabela } of TABELAS_BACKUP) {
      const client = (prisma as any)[model];
      if (!client || typeof client.findMany !== 'function') continue;
      try {
        // As tabelas de arquivos guardam os BYTES (foto/vídeo): serializar
        // isso em JSON gera centenas de MB e estoura a memória da API.
        // O dump guarda os metadados; os bytes ficam no banco.
        let consulta: any;
        if (model === 'midiaArquivoParte') {
          consulta = client.findMany({
            select: { id: true, conteudoId: true, ordem: true, tamanho: true, createdAt: true },
            take: LIMITE_LINHAS
          });
        } else if (model === 'arquivoIgreja') {
          consulta = client.findMany({
            select: { id: true, igreja_id: true, mimeType: true, nomeOriginal: true, tamanho: true, createdAt: true },
            take: LIMITE_LINHAS
          });
        } else {
          consulta = client.findMany({ take: LIMITE_LINHAS });
        }

        dados[tabela] = await consulta;
      } catch (erro: any) {
        console.warn(`[backup] Falha ao exportar a tabela ${tabela}: ${erro?.message}`);
        dados[tabela] = [];
      }
    }

    const conteudo = JSON.stringify(
      {
        geradoEm: new Date().toISOString(),
        formato: 'dump-json-ieq',
        tabelas: dados
      },
      (_chave, valor) => (typeof valor === 'bigint' ? valor.toString() : valor)
    );

    return { buffer: Buffer.from(conteudo, 'utf-8'), formato: 'json' };
  }

  /**
   * Gera o dump direto em arquivo, sem carregar tudo na memória.
   * Usa pg_dump (streaming) quando disponível; senão, exporta os metadados.
   */
  private static async gerarDumpEmArquivo(caminho: string): Promise<{ formato: 'sql' | 'json'; bytes: number }> {
    const viaPgDump = await this.gerarDumpComPgDumpParaArquivo(caminho);
    if (viaPgDump) {
      return { formato: 'sql', bytes: this.tamanhoArquivo(caminho) };
    }

    const dump = await this.gerarDump();
    writeFileSync(caminho, dump.buffer);
    return { formato: 'json', bytes: dump.buffer.length };
  }

  private static tamanhoArquivo(caminho: string): number {
    try {
      return statSync(caminho).size;
    } catch {
      return 0;
    }
  }

  /** Dump SQL via pg_dump gravando direto no arquivo (streaming). */
  private static async gerarDumpComPgDumpParaArquivo(caminho: string): Promise<boolean> {
    const binario = process.env.PG_DUMP_PATH || 'pg_dump';
    if (!binario) return false;

    try {
      const { spawn } = await import('node:child_process');
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) return false;

      return await new Promise<boolean>((resolve) => {
        const processo = spawn(binario, ['--no-owner', '--no-acl', databaseUrl], {
          stdio: ['ignore', 'pipe', 'pipe']
        });

        const saida = createWriteStream(caminho);
        let stderr = '';

        processo.stdout.pipe(saida);
        processo.stderr.on('data', (dado: Buffer) => { stderr += dado.toString(); });
        processo.on('error', () => {
          try { saida.close(); } catch { /* ignore */ }
          resolve(false);
        });
        saida.on('error', () => {
          try { processo.kill('SIGKILL'); } catch { /* ignore */ }
          resolve(false);
        });
        processo.on('close', (codigo) => {
          saida.on('finish', () => {
            if (codigo === 0) {
              resolve(true);
            } else {
              if (stderr) console.warn(`[backup] pg_dump indisponível: ${stderr.split('\n')[0]}`);
              resolve(false);
            }
          });
          saida.end();
        });
      });
    } catch {
      return false;
    }
  }

  /**
   * Criptografa um arquivo em streaming (chunk a chunk), sem estourar memória.
   * Usa o mesmo formato do OpenSSL ("Salted__" + salt + IV + ciphertext).
   */
  private static async criptografarArquivo(origem: string, destino: string): Promise<void> {
    const salt = crypto.randomBytes(8);
    const chave = derivarChaveOpenSsl(STORAGE_CONFIG.backup.encryptionKey, salt);
    const iv = crypto.randomBytes(16);

    await new Promise<void>((resolve, reject) => {
      const entrada = createReadStream(origem);
      const saida = createWriteStream(destino);
      const cipher = crypto.createCipheriv('aes-256-cbc', chave, iv);

      // Cabeçalho: "Salted__" + salt + IV
      saida.write(Buffer.from(OPENSSL_SALT_PREFIX, 'ascii'));
      saida.write(salt);
      saida.write(iv);

      entrada.on('error', reject);
      saida.on('error', reject);
      cipher.on('error', reject);
      saida.on('finish', () => resolve());

      entrada.pipe(cipher).pipe(saida);
    });
  }

  /**
   * Executa a rotina diária de backup: gera o dump, criptografa (AES-256),
   * grava o arquivo em disco e aplica a retenção configurada.
   *
   * Tudo é feito por STREAMING em disco: nada do dump fica na memória.
   */
  static async executarBackupDiario(dadosJaProntos?: Buffer): Promise<BackupRegistro> {
    const dataCriacao = new Date();

    // Grava o arquivo criptografado no disco (pasta BACKUP_DIR ou ./backups)
    const pastaBackup = process.env.BACKUP_DIR || 'backups';
    try {
      if (!existsSync(pastaBackup)) mkdirSync(pastaBackup, { recursive: true });
    } catch (erro: any) {
      console.warn(`[backup] Não foi possível criar a pasta de backup: ${erro?.message}`);
    }

    let extensao = 'json';
    const nomeArquivo = `backup_ieq_${dataCriacao.toISOString().replace(/[:.]/g, '-')}`;
    const caminhoBruto = join(pastaBackup, `${nomeArquivo}.bruto`);
    const caminhoFinal = join(pastaBackup, `${nomeArquivo}.${extensao}.enc`);

    try {
      if (dadosJaProntos) {
        writeFileSync(caminhoBruto, dadosJaProntos);
      } else {
        const dump = await this.gerarDumpEmArquivo(caminhoBruto);
        extensao = dump.formato;
      }

      await this.criptografarArquivo(caminhoBruto, caminhoFinal);
    } catch (erro: any) {
      console.warn(`[backup] Falha ao gerar o arquivo de backup: ${erro?.message}`);
    } finally {
      try { if (existsSync(caminhoBruto)) unlinkSync(caminhoBruto); } catch { /* ignore */ }
    }

    const tamanhoBytes = this.tamanhoArquivo(caminhoFinal);

    // CÓPIA OFF-SITE: o disco do Render é efêmero (some a cada deploy).
    // O arquivo criptografado é enviado para o bucket privado (R2/B2).
    let syncNuvem: SincronizacaoNuvem = { status: 'PENDENTE' };
    if (tamanhoBytes > 0) {
      try {
        const chave = `backups/${nomeArquivo}.${extensao}.enc`;
        const resultado = await CloudSyncService.enviarArquivo(caminhoFinal, chave);
        syncNuvem = {
          status: resultado.status,
          chave: resultado.chave,
          bucket: resultado.bucket,
          mensagem: resultado.mensagem,
          dataEnvio: new Date().toISOString()
        };
        if (resultado.sucesso) {
          console.log(`[backup] Cópia na nuvem concluída: ${resultado.chave}`);
        } else if (resultado.status === 'FALHA') {
          console.warn(`[backup] Falha ao copiar para a nuvem: ${resultado.mensagem}`);
        }
      } catch (erro: any) {
        syncNuvem = { status: 'FALHA', mensagem: erro?.message || String(erro) };
        console.warn('[backup] Falha ao copiar para a nuvem:', erro?.message || erro);
      }
    }

    const novoBackup: BackupRegistro = {
      id: `bkp-${Date.now()}`,
      nomeArquivo: `${nomeArquivo}.${extensao}.enc`,
      dataCriacao,
      tamanhoBytes,
      criptografado: true,
      status: tamanhoBytes > 0 ? 'SUCESSO' : 'FALHA',
      syncNuvem
    };

    historicoBackups.push(novoBackup);

    // Retenção: Mantém apenas os últimos N dias (configurável)
    const limiteRetencao = new Date(Date.now() - STORAGE_CONFIG.backup.retencaoDias * 24 * 60 * 60 * 1000);
    historicoBackups = historicoBackups.filter((b) => b.dataCriacao >= limiteRetencao);

    // Retenção REAL no disco: os arquivos .enc antigos são apagados.
    // Antes isso só filtrava o histórico em memória e o disco crescia sem limite.
    this.aplicarRetencaoDisco(pastaBackup, limiteRetencao);

    // Registra auditoria persistente no PostgreSQL (sobrevive a restarts do container)
    try {
      const { prisma } = await import('../config/prisma.ts');
      const igreja = await prisma.igreja.findFirst({ select: { id: true } });
      if (igreja) {
        await prisma.logAuditoria.create({
          data: {
            igreja_id: igreja.id,
            acao: 'BACKUP_SISTEMA',
            recurso: 'SISTEMA',
            detalhesJson: JSON.stringify({
              nomeArquivo: novoBackup.nomeArquivo,
              tamanhoBytes: novoBackup.tamanhoBytes,
              status: novoBackup.status,
              syncNuvem: novoBackup.syncNuvem
            }),
            createdAt: dataCriacao
          }
        });
      }
    } catch (e: any) {
      console.warn('[backup] Aviso ao registrar log de auditoria do backup:', e?.message || e);
    }

    return novoBackup;
  }

  /**
   * Apaga do disco os backups (.enc) que passaram do prazo de retenção.
   * Sem isso o disco do servidor acumulava dumps para sempre.
   */
  private static aplicarRetencaoDisco(pastaBackup: string, limiteRetencao: Date): number {
    let removidos = 0;
    try {
      if (!existsSync(pastaBackup)) return 0;
      for (const arquivo of readdirSync(pastaBackup)) {
        if (!arquivo.endsWith('.enc')) continue;
        const caminho = join(pastaBackup, arquivo);
        try {
          const stats = statSync(caminho);
          if (stats.mtime < limiteRetencao) {
            unlinkSync(caminho);
            removidos++;
          }
        } catch {
          // arquivo removido entre listagem e exclusão: ignora
        }
      }
    } catch (erro: any) {
      console.warn(`[backup] Falha ao aplicar retenção no disco: ${erro?.message}`);
    }
    if (removidos > 0) {
      console.log(`[backup] Retenção no disco: ${removidos} backup(s) antigo(s) removido(s).`);
    }
    return removidos;
  }

  /**
   * Lê arquivos de backup existentes em disco caso a memória esteja vazia.
   */
  static carregarHistoricoDoDisco(): void {
    if (historicoBackups.length > 0) return;
    const pastaBackup = process.env.BACKUP_DIR || 'backups';
    try {
      if (!existsSync(pastaBackup)) return;
      const arquivos = readdirSync(pastaBackup).filter((f) => f.endsWith('.enc'));
      for (const arq of arquivos) {
        const caminho = join(pastaBackup, arq);
        const stats = statSync(caminho);
        let dataCriacao = stats.mtime;
        const match = arq.match(/backup_ieq_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
        if (match) {
          const iso = match[1].replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1T$2:$3:$4.$5Z');
          const d = new Date(iso);
          if (!isNaN(d.getTime())) dataCriacao = d;
        }
        historicoBackups.push({
          id: `bkp-disco-${arq}`,
          nomeArquivo: arq,
          dataCriacao,
          tamanhoBytes: stats.size,
          criptografado: true,
          status: stats.size > 0 ? 'SUCESSO' : 'FALHA'
        });
      }
    } catch {
      // Ignora falhas de leitura
    }
  }

  /**
   * Lê o último registro de backup salvo na tabela de auditoria (banco persistente).
   */
  static async carregarHistoricoDoBanco(): Promise<void> {
    try {
      const { prisma } = await import('../config/prisma.ts');
      const ultimoLog = await prisma.logAuditoria.findFirst({
        where: { acao: 'BACKUP_SISTEMA' },
        orderBy: { createdAt: 'desc' }
      });
      if (ultimoLog) {
        let detalhes: any = {};
        try { detalhes = JSON.parse(ultimoLog.detalhesJson || '{}'); } catch {}
        const jaExiste = historicoBackups.some(
          (b) => Math.abs(b.dataCriacao.getTime() - ultimoLog.createdAt.getTime()) < 1000
        );
        if (!jaExiste) {
          historicoBackups.push({
            id: ultimoLog.id,
            nomeArquivo: detalhes.nomeArquivo || `backup_ieq_${ultimoLog.createdAt.toISOString()}`,
            dataCriacao: ultimoLog.createdAt,
            tamanhoBytes: Number(detalhes.tamanhoBytes) || 1024,
            criptografado: true,
            status: (detalhes.status as any) || 'SUCESSO',
            syncNuvem: detalhes.syncNuvem || undefined
          });
        }
      }
    } catch {
      // Ignora erro se banco indisponível
    }
  }

  /**
   * Verifica o status de saúde do backup para o Painel do Pastor.
   * Alerta se o último backup tiver mais de TEMPO_ALERTA_HORAS (padrão: 48h).
   *
   * Campos usados pelo painel (Pastor e Admin):
   * - status: SAUDAVEL | ATENCAO | CRITICO
   * - mensagem: aviso legível (é o campo exibido no painel)
   * - ultimoBackupEm: data do último backup em ISO
   * - nuvemConfigurada / copiaNuvem: situação da cópia fora do servidor
   */
  static verificarStatusBackupParaPastor(): {
    status: 'SAUDAVEL' | 'ATENCAO' | 'CRITICO';
    alertaBackupPendente: boolean;
    mensagemAlerta: string | null;
    mensagem: string | null;
    ultimoBackup: BackupRegistro | null;
    ultimoBackupEm: string | null;
    horasDesdeUltimoBackup: number;
    totalBackupsRetidos: number;
    nuvemConfigurada: boolean;
    copiaNuvem: SincronizacaoNuvem | null;
  } {
    if (historicoBackups.length === 0) {
      this.carregarHistoricoDoDisco();
    }

    const backupsOrdenados = [...historicoBackups].sort(
      (a, b) => b.dataCriacao.getTime() - a.dataCriacao.getTime()
    );

    const ultimoBackup = backupsOrdenados[0] || null;
    const nuvemConfigurada = CloudSyncService.configurado();

    if (!ultimoBackup) {
      return {
        status: 'CRITICO',
        alertaBackupPendente: true,
        mensagemAlerta: `ATENÇÃO: Nenhum backup do sistema foi localizado nas últimas ${TEMPO_ALERTA_HORAS} horas.`,
        mensagem: `Nenhum backup localizado nas últimas ${TEMPO_ALERTA_HORAS} horas.`,
        ultimoBackup: null,
        ultimoBackupEm: null,
        horasDesdeUltimoBackup: 999,
        totalBackupsRetidos: 0,
        nuvemConfigurada,
        copiaNuvem: null
      };
    }

    const agora = Date.now();
    const diffMs = agora - ultimoBackup.dataCriacao.getTime();
    const horasDesdeUltimoBackup = Number((diffMs / (1000 * 60 * 60)).toFixed(1));

    const alertaBackupPendente = horasDesdeUltimoBackup > TEMPO_ALERTA_HORAS;
    const mensagemAlerta = alertaBackupPendente
      ? `ALERTA DE SEGURANÇA: O último backup tem mais de ${TEMPO_ALERTA_HORAS}h (${horasDesdeUltimoBackup}h atrás). Verifique a rotina de replicação.`
      : null;

    // A cópia na nuvem é a que sobrevive ao redeploy (o disco do Render é efêmero).
    const copiaNuvem = ultimoBackup.syncNuvem || null;
    const nuvemEmFalha =
      nuvemConfigurada &&
      (!copiaNuvem || copiaNuvem.status === 'FALHA' || copiaNuvem.status === 'PENDENTE');
    const nuvemNaoConfigurada = !nuvemConfigurada;

    let status: 'SAUDAVEL' | 'ATENCAO' | 'CRITICO' = 'SAUDAVEL';
    if (ultimoBackup.status === 'FALHA') {
      status = 'CRITICO';
    } else if (alertaBackupPendente || nuvemEmFalha) {
      status = 'ATENCAO';
    }

    const partes: string[] = [];
    if (mensagemAlerta) partes.push(mensagemAlerta);
    if (STORAGE_CONFIG.backup.usandoChavePadrao) {
      partes.push(
        'ATENÇÃO: BACKUP_ENCRYPTION_KEY não configurada — os backups usam a chave padrão (pública no código). Defina a variável no painel do Render.'
      );
      if (status === 'SAUDAVEL') status = 'ATENCAO';
    }
    if (nuvemEmFalha) {
      partes.push(
        'O último backup ainda NÃO foi copiado para a nuvem (bucket externo). Um redeploy pode apagar o arquivo do servidor.'
      );
    } else if (nuvemNaoConfigurada) {
      partes.push(
        'Cópia para a nuvem não configurada: o backup fica apenas no disco do servidor (efêmero no Render).'
      );
    } else if (copiaNuvem?.status === 'ENVIADO') {
      partes.push(`Backup copiado para a nuvem (${copiaNuvem.bucket || 'bucket'}).`);
    }

    return {
      status,
      alertaBackupPendente,
      mensagemAlerta,
      mensagem: partes.length > 0 ? partes.join(' ') : 'Backup regular e replicado para a nuvem.',
      ultimoBackup,
      ultimoBackupEm: ultimoBackup.dataCriacao.toISOString(),
      horasDesdeUltimoBackup,
      totalBackupsRetidos: historicoBackups.length,
      nuvemConfigurada,
      copiaNuvem
    };
  }

  /**
   * Injeta registro de backup para testes
   */
  static _setHistorico(registros: BackupRegistro[]) {
    historicoBackups = registros;
  }
}
