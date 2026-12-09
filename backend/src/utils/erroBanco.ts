/**
 * Classificação de erros de banco de dados.
 *
 * POR QUE EXISTE:
 * Em produção (Render) o Postgres pode ficar inacessível por alguns minutos
 * (instância expirada, reinício da rede privada, cold start, manutenção).
 * Sem tratamento, qualquer consulta que falhasse devolvia HTTP 500 com a
 * mensagem técnica do Prisma ("Can't reach database server at ..."), que:
 *  - quebrava a vitrine pública (link compartilhável) com erro 500;
 *  - expunha detalhes de infraestrutura;
 *  - não dizia ao usuário o que fazer.
 *
 * REGRA: banco inacessível = 503 (Service Unavailable) + Retry-After,
 * nunca 500 (o erro é temporário e do servidor, não do pedido do cliente).
 */

/** Códigos do Prisma que significam "não consegui falar com o banco". */
export const CODIGOS_BANCO_INDISPONIVEL: string[] = [
  'P1000', // Authentication failed (banco recusou a conexão)
  'P1001', // Can't reach database server
  'P1002', // Connection timed out
  'P1003', // Database does not exist
  'P1008', // Operations timed out
  'P1010', // Access denied
  'P1011', // TLS connection error
  'P1017', // Server has closed the connection
  'P2024' // Timed out fetching a new connection from the pool
];

/** Mensagens técnicas (do Prisma/Postgres) que caracterizam banco fora do ar. */
const PADROES_BANCO_INDISPONIVEL: RegExp[] = [
  /can'?t reach database server/i,
  /timed out fetching a new connection/i,
  /connection refused/i,
  /econnrefused/i,
  /etimedout/i,
  /enotfound/i,
  /ehostunreach/i,
  /enetunreach/i,
  /getaddrinfo/i,
  /the database system is starting up/i,
  /server has closed the connection/i,
  /connection terminated/i,
  /terminating connection due to administrator command/i,
  /too many connections/i,
  /database is not available/i
];

/** Mensagem amigável exibida ao usuário final (nunca mostra host/credencial). */
export const MENSAGEM_BANCO_INDISPONIVEL =
  'Sistema temporariamente indisponível: o banco de dados está inacessível. Tente novamente em alguns instantes.';

/** Nome do erro devolvido no JSON (frontend usa para diferenciar de 404/500). */
export const CODIGO_ERRO_BANCO_INDISPONIVEL = 'BancoIndisponivel';

/**
 * Descobre se o erro recebido é (ou foi causado por) banco de dados inacessível.
 * Aceita: PrismaClientInitializationError, PrismaClientKnownRequestError,
 * erros do driver (`pg`), erros de rede e objetos serializados por middleware.
 */
export function isErroBancoIndisponivel(erro: unknown): boolean {
  if (!erro) return false;

  const candidato = erro as any;
  const codigos: string[] = [];
  if (typeof candidato.code === 'string') codigos.push(candidato.code);
  if (typeof candidato.errorCode === 'string') codigos.push(candidato.errorCode);
  if (Array.isArray(candidato.errors)) {
    for (const item of candidato.errors) {
      if (item && typeof item.code === 'string') codigos.push(item.code);
    }
  }

  if (codigos.some((codigo) => CODIGOS_BANCO_INDISPONIVEL.includes(codigo))) {
    return true;
  }

  const texto = [
    typeof candidato.message === 'string' ? candidato.message : '',
    typeof candidato.originalMessage === 'string' ? candidato.originalMessage : '',
    typeof candidato.originalError?.message === 'string' ? candidato.originalError.message : ''
  ]
    .join(' ')
    .trim();

  if (!texto) return false;
  return PADROES_BANCO_INDISPONIVEL.some((padrao) => padrao.test(texto));
}

/**
 * Monta a resposta JSON padrão para banco inacessível.
 * O mesmo formato é usado pelo errorHandler e pelas rotas públicas.
 */
export function respostaBancoIndisponivel(): {
  error: string;
  message: string;
  status: number;
  retryAfter: number;
} {
  return {
    error: CODIGO_ERRO_BANCO_INDISPONIVEL,
    message: MENSAGEM_BANCO_INDISPONIVEL,
    status: 503,
    retryAfter: 30
  };
}
