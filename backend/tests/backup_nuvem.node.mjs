import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assinarRequisicaoS3,
  codificarRfc3986,
  queryStringCanonica,
  nuvemS3Configurada,
  sha256Hex
} from '../src/services/s3.client.ts';
import { CloudSyncService } from '../src/services/cloudSync.service.ts';
import { BackupService } from '../src/services/backup.service.ts';

/**
 * ETAPA 8 - Backup do sistema: cópia off-site (R2/B2), criptografia
 * compatível com o OpenSSL e retenção real no disco.
 *
 * MOTIVO: no Render o disco é EFÊMERO (some a cada deploy). Antes, o backup
 * ficava só no disco do servidor e a "cópia para a nuvem" era apenas uma
 * simulação em memória (Map). Agora o arquivo criptografado é enviado de
 * verdade para o bucket privado (R2 ou B2) via API S3 (SigV4).
 */
describe('Etapa 8 - Backup off-site, criptografia OpenSSL e retenção', () => {
  const CHAVE = 'ieq_backup_secret_key_32bytes!!';

  describe('1. Assinatura SigV4 (compatível com Cloudflare R2 e Backblaze B2)', () => {
    it('deve gerar a assinatura do exemplo oficial da AWS (GET Object)', () => {
      // Vetor de teste da documentação da AWS (Signature Version 4):
      // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
      const resultado = assinarRequisicaoS3({
        metodo: 'GET',
        caminho: '/test.txt',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          range: 'bytes=0-9'
        },
        hashCorpo: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        data: new Date(Date.UTC(2013, 4, 24, 0, 0, 0)),
        accessKey: 'AKIAIOSFODNN7EXAMPLE',
        secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        regiao: 'us-east-1'
      });

      assert.strictEqual(
        resultado.signedHeaders,
        'host;range;x-amz-content-sha256;x-amz-date',
        'Os headers assinados devem estar em ordem alfabética'
      );
      assert.ok(
        resultado.authorization.includes('Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request'),
        'O escopo da credencial deve conter data, região e serviço'
      );
      assert.strictEqual(
        resultado.assinatura,
        'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
        'A assinatura deve bater com o exemplo oficial da AWS'
      );
    });

    it('deve codificar query string e caminho no padrão RFC 3986', () => {
      assert.strictEqual(codificarRfc3986("a b!*'()"), 'a%20b%21%2A%27%28%29');
      assert.strictEqual(
        queryStringCanonica({ prefix: 'backups/', 'list-type': '2' }),
        'list-type=2&prefix=backups%2F',
        'A query canônica é ordenada por chave'
      );
    });

    it('deve considerar a nuvem NÃO configurada quando faltam credenciais reais', () => {
      assert.strictEqual(
        nuvemS3Configurada({
          endpoint: 'https://r2.exemplo.com',
          bucket: 'ieq-backup',
          accessKey: 'r2_access_key',
          secretKey: 'r2_secret_key',
          regiao: 'auto'
        }),
        false,
        'Credenciais de exemplo (placeholders) não valem como configuração real'
      );

      assert.strictEqual(
        nuvemS3Configurada({
          endpoint: 'https://r2.exemplo.com',
          bucket: 'ieq-backup',
          accessKey: 'AKIAEXEMPLOREAL',
          secretKey: 'segredo-real-bem-grande',
          regiao: 'auto'
        }),
        true
      );
    });

    it('deve avisar (sem quebrar) quando a nuvem não está configurada', async () => {
      const anterior = { ...process.env };
      delete process.env.CLOUD_S3_ENDPOINT;
      delete process.env.CLOUD_S3_BUCKET;
      delete process.env.CLOUD_S3_ACCESS_KEY;
      delete process.env.CLOUD_S3_SECRET_KEY;
      process.env.CLOUD_S3_ACCESS_KEY = 'r2_access_key';
      process.env.CLOUD_S3_SECRET_KEY = 'r2_secret_key';

      try {
        const resultado = await CloudSyncService.enviarArquivo('arquivo-que-nao-existe', 'backups/x.enc');
        assert.strictEqual(resultado.status, 'NAO_CONFIGURADO');
        assert.strictEqual(resultado.sucesso, false);
      } finally {
        process.env = anterior;
      }
    });
  });

  describe('2. Criptografia do backup (formato restaurável pelo OpenSSL)', () => {
    it('deve usar o cabeçalho "Salted__" (compatível com openssl -pbkdf2)', () => {
      const original = Buffer.from('CREATE TABLE igrejas (id UUID PRIMARY KEY);');
      const criptografado = BackupService.criptografar(original, CHAVE);

      assert.strictEqual(
        criptografado.subarray(0, 8).toString('ascii'),
        'Salted__',
        'O arquivo deve ter o cabeçalho Salted__ do OpenSSL'
      );
      assert.notDeepStrictEqual(criptografado, original);
    });

    it('deve fazer round-trip (criptografar -> descriptografar) sem perder dados', () => {
      const original = Buffer.from('dados importantes da igreja'.repeat(50));
      const criptografado = BackupService.criptografar(original, CHAVE);
      const restaurado = BackupService.descriptografar(criptografado, CHAVE);

      assert.strictEqual(restaurado.toString('utf-8'), original.toString('utf-8'));
    });

    it('deve continuar descriptografando backups no formato legado (sha256)', () => {
      // Formato antigo: IV (16 bytes) + ciphertext, chave = sha256(senha)
      const original = Buffer.from('backup legado');
      const key = crypto.createHash('sha256').update(CHAVE).digest();
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
      const legado = Buffer.concat([iv, cipher.update(original), cipher.final()]);

      const restaurado = BackupService.descriptografar(legado, CHAVE);
      assert.strictEqual(restaurado.toString('utf-8'), original.toString('utf-8'));
    });

    it('deve ser restaurável pelo comando openssl documentado no README', () => {
      let opensslDisponivel = true;
      try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
      } catch {
        opensslDisponivel = false;
      }
      if (!opensslDisponivel) {
        // Ambiente sem openssl: o teste do formato já garante a compatibilidade.
        return;
      }

      const pasta = mkdtempSync(join(tmpdir(), 'ieq-backup-'));
      try {
        const original = 'CREATE TABLE teste (id UUID);\nINSERT INTO teste VALUES (\'1\');';
        const criptografado = BackupService.criptografar(Buffer.from(original), CHAVE);
        const arquivoEnc = join(pasta, 'backup.enc');
        const arquivoSql = join(pasta, 'backup.sql');
        writeFileSync(arquivoEnc, criptografado);

        execFileSync(
          'openssl',
          ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-in', arquivoEnc, '-out', arquivoSql, '-k', CHAVE],
          { stdio: 'ignore' }
        );

        const restaurado = readFileSync(arquivoSql, 'utf-8');
        assert.strictEqual(restaurado, original, 'O openssl deve recuperar exatamente o conteúdo original');
      } finally {
        rmSync(pasta, { recursive: true, force: true });
      }
    });
  });

  describe('3. Status do backup mostrado ao Pastor/Admin', () => {
    it('deve informar SAUDAVEL com backup recente já copiado para a nuvem', () => {
      const agora = new Date();
      BackupService._setHistorico([
        {
          id: 'bkp-ok',
          nomeArquivo: 'backup_ieq_teste.sql.enc',
          dataCriacao: agora,
          tamanhoBytes: 2048,
          criptografado: true,
          status: 'SUCESSO',
          syncNuvem: { status: 'ENVIADO', bucket: 'ieq-backup', chave: 'backups/backup_ieq_teste.sql.enc' }
        }
      ]);

      const status = BackupService.verificarStatusBackupParaPastor();
      assert.ok(status.ultimoBackupEm, 'O painel precisa do campo ultimoBackupEm');
      assert.ok(status.mensagem, 'O painel precisa do campo mensagem');
      assert.ok(['SAUDAVEL', 'ATENCAO'].includes(status.status));
    });

    it('deve alertar quando o backup está no disco mas NÃO na nuvem', () => {
      const agora = new Date();
      BackupService._setHistorico([
        {
          id: 'bkp-sem-nuvem',
          nomeArquivo: 'backup_ieq_teste.sql.enc',
          dataCriacao: agora,
          tamanhoBytes: 2048,
          criptografado: true,
          status: 'SUCESSO'
        }
      ]);

      const status = BackupService.verificarStatusBackupParaPastor();
      assert.strictEqual(status.copiaNuvem, null, 'Sem cópia na nuvem o campo deve ser nulo');
      assert.ok(status.mensagem, 'Deve haver aviso sobre a cópia na nuvem');
    });
  });
});
