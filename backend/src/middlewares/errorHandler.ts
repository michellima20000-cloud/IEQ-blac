import type { Request, Response, NextFunction } from 'express';
import { isErroBancoIndisponivel, respostaBancoIndisponivel } from '../utils/erroBanco.ts';

export function errorHandler(
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  // Banco de dados inacessível: é uma falha TEMPORÁRIA do servidor.
  // Respondemos 503 (e não 500) para que o navegador/PWA possa tentar de novo
  // e para não expor a mensagem técnica do Prisma (host/porta do banco).
  if (isErroBancoIndisponivel(err)) {
    const resposta = respostaBancoIndisponivel();
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        method: req.method,
        path: req.originalUrl,
        statusCode: resposta.status,
        errorName: 'BancoIndisponivel'
      })
    );
    res.setHeader('Retry-After', String(resposta.retryAfter));
    res.status(resposta.status).json({
      error: resposta.error,
      message: resposta.message,
      timestamp: new Date().toISOString()
    });
    return;
  }

  const statusCode = err.statusCode || 500;
  const message = err.message || 'Erro interno no servidor.';

  // Log estruturado em JSON
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl,
      ip: req.ip,
      statusCode,
      errorName: err.name,
      message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
    })
  );

  res.status(statusCode).json({
    error: err.name || 'ErroInterno',
    message,
    timestamp: new Date().toISOString()
  });
}
