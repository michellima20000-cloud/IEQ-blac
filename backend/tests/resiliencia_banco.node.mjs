import { describe, it } from 'node:test';
import assert from 'node:assert';
import { errorHandler } from '../src/middlewares/errorHandler.ts';
import {
  isErroBancoIndisponivel,
  respostaBancoIndisponivel,
  MENSAGEM_BANCO_INDISPONIVEL
} from '../src/utils/erroBanco.ts';

/**
 * ETAPA 7 - Resiliência quando o banco de dados está inacessível.
 *
 * CONTEXTO REAL (09/12/2026): o Postgres do Render ficou inacessível
 * ("Can't reach database server at dpg-...:5432"). A vitrine pública
 * respondia HTTP 500 com a mensagem técnica do Prisma. Agora a API
 * responde 503 com mensagem amigável e o front mostra "Tentar novamente".
 */
describe('Etapa 7 - Resiliência com banco de dados inacessível', () => {
  function respostaFalsa() {
    const res = {
      statusCode: 200,
      headers: {},
      body: null,
      setHeader(chave, valor) { res.headers[chave] = valor; return res; },
      status(codigo) { res.statusCode = codigo; return res; },
      json(payload) { res.body = payload; return res; }
    };
    return res;
  }

  const requisicaoFalsa = {
    method: 'GET',
    originalUrl: '/api/v1/publico/vitrine/ieq-cidade-nova',
    ip: '127.0.0.1'
  };

  describe('1. Classificação do erro de banco', () => {
    it('deve reconhecer o erro de inicialização do Prisma (P1001)', () => {
      const erro = {
        name: 'PrismaClientInitializationError',
        errorCode: 'P1001',
        message: "Can't reach database server at `dpg-dbn6eq3bc2fs738m3t4g-a:5432`"
      };
      assert.strictEqual(isErroBancoIndisponivel(erro), true, 'P1001 deve ser classificado como banco fora do ar');
    });

    it('deve reconhecer timeout de conexão e recusa de conexão', () => {
      assert.strictEqual(
        isErroBancoIndisponivel({ code: 'P1002', message: 'Timed out fetching a new connection' }),
        true
      );
      assert.strictEqual(
        isErroBancoIndisponivel({ message: 'connect ECONNREFUSED 10.0.0.1:5432' }),
        true
      );
      assert.strictEqual(
        isErroBancoIndisponivel({ message: 'getaddrinfo ENOTFOUND dpg-invalido' }),
        true
      );
    });

    it('NÃO deve confundir erro de aplicação/validação com banco fora do ar', () => {
      assert.strictEqual(isErroBancoIndisponivel({ message: 'Registro não encontrado' }), false);
      assert.strictEqual(isErroBancoIndisponivel({ code: 'P2002', message: 'Unique constraint failed' }), false);
      assert.strictEqual(isErroBancoIndisponivel(new Error('senha inválida')), false);
      assert.strictEqual(isErroBancoIndisponivel(null), false);
      assert.strictEqual(isErroBancoIndisponivel(undefined), false);
    });
  });

  describe('2. Resposta HTTP quando o banco cai', () => {
    it('deve responder 503 (e NÃO 500) com mensagem amigável e Retry-After', () => {
      const res = respostaFalsa();
      errorHandler(
        { name: 'PrismaClientInitializationError', errorCode: 'P1001', message: "Can't reach database server at `dpg-x:5432`" },
        requisicaoFalsa,
        res,
        () => {}
      );

      assert.strictEqual(res.statusCode, 503, 'Banco inacessível é falha temporária: 503, não 500');
      assert.strictEqual(res.body.error, 'BancoIndisponivel');
      assert.strictEqual(res.body.message, MENSAGEM_BANCO_INDISPONIVEL);
      assert.ok(res.headers['Retry-After'], 'Deve informar Retry-After para o cliente tentar de novo');
    });

    it('NÃO deve expor host/porta do banco na resposta', () => {
      const res = respostaFalsa();
      errorHandler(
        { message: "Can't reach database server at `dpg-secreto:5432`" },
        requisicaoFalsa,
        res,
        () => {}
      );

      const serializado = JSON.stringify(res.body);
      assert.ok(!serializado.includes('dpg-secreto'), 'Não pode vazar o host interno do banco');
      assert.ok(!serializado.includes('5432'), 'Não pode vazar a porta do banco');
    });

    it('deve manter 500 para erros que NÃO são de banco', () => {
      const res = respostaFalsa();
      errorHandler(
        { name: 'ErroGenerico', message: 'Falha inesperada no processamento' },
        requisicaoFalsa,
        res,
        () => {}
      );

      assert.strictEqual(res.statusCode, 500);
      assert.strictEqual(res.body.message, 'Falha inesperada no processamento');
    });
  });

  describe('3. Payload padrão de indisponibilidade', () => {
    it('deve ter status 503 e código estável para o front differentiate', () => {
      const resposta = respostaBancoIndisponivel();
      assert.strictEqual(resposta.status, 503);
      assert.strictEqual(resposta.error, 'BancoIndisponivel');
      assert.ok(resposta.retryAfter >= 10, 'Retry-After deve ser de pelo menos 10 segundos');
    });
  });
});
