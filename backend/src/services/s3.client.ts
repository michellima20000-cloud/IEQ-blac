import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { STORAGE_CONFIG } from '../config/storage.ts';

/**
 * Cliente S3 mínimo (compatível com Cloudflare R2 e Backblaze B2).
 *
 * POR QUE SEM O SDK DA AWS (@aws-sdk/client-s3):
 * - O plano gratuito do Render tem 512 MB de RAM e o build é limitado: o SDK
 *   completo adiciona dezenas de MB de dependências e tempo de instalação;
 * - O uso é bem restrito (PUT de um arquivo + GET de listagem), então uma
 *   implementação de ~150 linhas com a assinatura SigV4 (node:crypto) resolve;
 * - Sem dependência nova = menos risco de build quebrado em produção.
 *
 * REFERÊNCIA: AWS Signature Version 4 (documentação "Authenticating Requests").
 */

export interface CredenciaisS3 {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  regiao: string;
}

export interface ResultadoS3 {
  ok: boolean;
  status?: number;
  mensagem: string;
  corpo?: string;
}

const PLACEHOLDERS = new Set(['', 'r2_access_key', 'r2_secret_key']);

/** SHA-256 em hexadecimal. */
export function sha256Hex(dado: string | Buffer): string {
  return createHash('sha256').update(dado).digest('hex');
}

function hmac(chave: Buffer | string, dados: string): Buffer {
  return createHmac('sha256', chave).update(dados).digest();
}

/** Codificação RFC 3986 (encodeURIComponent + escape de !'()*). */
export function codificarRfc3986(valor: string): string {
  return encodeURIComponent(valor).replace(/[!'()*]/g, (caractere) =>
    `%${caractere.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** Codifica cada segmento do caminho preservando as barras. */
export function codificarCaminho(caminho: string): string {
  return caminho
    .split('/')
    .map((segmento) => (segmento ? codificarRfc3986(segmento) : ''))
    .join('/');
}

/** Monta a query string canônica (pares ordenados por chave). */
export function queryStringCanonica(consulta: Record<string, string> = {}): string {
  return Object.keys(consulta)
    .sort()
    .map((chave) => `${codificarRfc3986(chave)}=${codificarRfc3986(consulta[chave] ?? '')}`)
    .join('&');
}

export interface OpcoesAssinatura {
  metodo: string;
  caminho: string;
  consulta?: Record<string, string>;
  headers?: Record<string, string>;
  hashCorpo: string;
  data?: Date;
  accessKey: string;
  secretKey: string;
  regiao: string;
  servico?: string;
  /** Host alternativo (ex.: bucket em style virtual-hosted). */
  host?: string;
}

export interface ResultadoAssinatura {
  authorization: string;
  amzDate: string;
  signedHeaders: string;
  canonicalRequest: string;
  stringToSign: string;
  assinatura: string;
}

/**
 * Calcula a assinatura SigV4 de uma requisição S3.
 * Exportado para allow de teste com o vetor oficial da AWS.
 */
export function assinarRequisicaoS3(opcoes: OpcoesAssinatura): ResultadoAssinatura {
  const {
    metodo,
    caminho,
    consulta = {},
    headers = {},
    hashCorpo,
    accessKey,
    secretKey,
    regiao = 'us-east-1',
    servico = 's3'
  } = opcoes;

  const data = opcoes.data || new Date();
  // Formato AWS: YYYYMMDDTHHMMSSZ
  const amzDate = data.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dataStamp = amzDate.slice(0, 8);

  const todosHeaders: Record<string, string> = {};
  for (const [nome, valor] of Object.entries(headers)) {
    todosHeaders[nome.toLowerCase()] = String(valor).trim().replace(/\s+/g, ' ');
  }
  todosHeaders['x-amz-date'] = amzDate;
  todosHeaders['x-amz-content-sha256'] = hashCorpo;
  if (opcoes.host) todosHeaders.host = opcoes.host;

  const nomesHeaders = Object.keys(todosHeaders).sort();
  const canonicalHeaders = nomesHeaders
    .map((nome) => `${nome}:${todosHeaders[nome]}\n`)
    .join('');
  const signedHeaders = nomesHeaders.join(';');

  const canonicalRequest = [
    metodo.toUpperCase(),
    codificarCaminho(caminho),
    queryStringCanonica(consulta),
    canonicalHeaders,
    signedHeaders,
    hashCorpo
  ].join('\n');

  const credentialScope = `${dataStamp}/${regiao}/${servico}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const chaveData = hmac(`AWS4${secretKey}`, dataStamp);
  const chaveRegiao = hmac(chaveData, regiao);
  const chaveServico = hmac(chaveRegiao, servico);
  const chaveAssinatura = hmac(chaveServico, 'aws4_request');
  const assinatura = createHmac('sha256', chaveAssinatura).update(stringToSign).digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${assinatura}`;

  return { authorization, amzDate, signedHeaders, canonicalRequest, stringToSign, assinatura };
}

/** Lê as credenciais do ambiente no momento da chamada (facilita testes). */
export function credenciaisS3DoAmbiente(): CredenciaisS3 {
  return {
    endpoint: (process.env.CLOUD_S3_ENDPOINT || STORAGE_CONFIG.cloudS3.endpoint).replace(/\/+$/, ''),
    bucket: process.env.CLOUD_S3_BUCKET || STORAGE_CONFIG.cloudS3.bucket,
    accessKey: process.env.CLOUD_S3_ACCESS_KEY || STORAGE_CONFIG.cloudS3.accessKey,
    secretKey: process.env.CLOUD_S3_SECRET_KEY || STORAGE_CONFIG.cloudS3.secretKey,
    regiao: process.env.CLOUD_S3_REGION || STORAGE_CONFIG.cloudS3.region
  };
}

/** A nuvem está configurada de verdade (endpoint, bucket e credenciais reais)? */
export function nuvemS3Configurada(credenciais?: CredenciaisS3): boolean {
  const c = credenciais || credenciaisS3DoAmbiente();
  if (!c.endpoint || !c.bucket) return false;
  if (PLACEHOLDERS.has(c.accessKey) || PLACEHOLDERS.has(c.secretKey)) return false;
  return c.accessKey.length > 4 && c.secretKey.length > 4;
}

/** Calcula o SHA-256 do arquivo em streaming (sem carregar na memória). */
export async function hashArquivo(caminho: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(caminho)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/**
 * Envia um arquivo do disco para o bucket (PUT), sem carregar o arquivo
 * inteiro na memória (o backup pode ter dezenas de MB).
 */
export async function enviarArquivoS3(
  caminhoLocal: string,
  chave: string,
  credenciais?: CredenciaisS3
): Promise<ResultadoS3> {
  const c = credenciais || credenciaisS3DoAmbiente();
  if (!nuvemS3Configurada(c)) {
    return { ok: false, mensagem: 'Cópia para a nuvem não configurada (CLOUD_S3_* ausente).' };
  }

  try {
    const info = await stat(caminhoLocal);
    const hashCorpo = await hashArquivo(caminhoLocal);
    const caminho = `/${codificarRfc3986(c.bucket)}/${codificarCaminho(chave)}`;
    const url = `${c.endpoint}${caminho}`;

    const assinatura = assinarRequisicaoS3({
      metodo: 'PUT',
      caminho,
      hashCorpo,
      accessKey: c.accessKey,
      secretKey: c.secretKey,
      regiao: c.regiao
    });

    const corpo = Readable.toWeb(createReadStream(caminhoLocal)) as any;
    const resposta = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: assinatura.authorization,
        'x-amz-date': assinatura.amzDate,
        'x-amz-content-sha256': hashCorpo,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size)
      },
      body: corpo,
      duplex: 'half'
    } as any);

    if (resposta.ok) {
      return { ok: true, status: resposta.status, mensagem: `Arquivo enviado (${info.size} bytes).` };
    }

    const texto = await resposta.text().catch(() => '');
    return {
      ok: false,
      status: resposta.status,
      mensagem: `Falha ao enviar para a nuvem (HTTP ${resposta.status}). ${texto.slice(0, 200)}`.trim()
    };
  } catch (erro: any) {
    return { ok: false, mensagem: `Falha de rede ao enviar para a nuvem: ${erro?.message || erro}` };
  }
}

/**
 * Baixa um objeto do bucket para o disco (streaming, sem carregar na memória).
 * Usado pela restauração de backup: o arquivo criptografado vem do bucket
 * (R2/B2) e é descriptografado localmente.
 */
export async function baixarObjetoS3(
  chave: string,
  caminhoDestino: string,
  credenciais?: CredenciaisS3
): Promise<ResultadoS3> {
  const c = credenciais || credenciaisS3DoAmbiente();
  if (!nuvemS3Configurada(c)) {
    return { ok: false, mensagem: 'Cópia para a nuvem não configurada (CLOUD_S3_* ausente).' };
  }

  try {
    const caminho = `/${codificarRfc3986(c.bucket)}/${codificarCaminho(chave)}`;
    const hashCorpo = sha256Hex('');
    const assinatura = assinarRequisicaoS3({
      metodo: 'GET',
      caminho,
      hashCorpo,
      accessKey: c.accessKey,
      secretKey: c.secretKey,
      regiao: c.regiao
    });

    const resposta = await fetch(`${c.endpoint}${caminho}`, {
      method: 'GET',
      headers: {
        Authorization: assinatura.authorization,
        'x-amz-date': assinatura.amzDate,
        'x-amz-content-sha256': hashCorpo
      }
    });

    if (!resposta.ok) {
      const texto = await resposta.text().catch(() => '');
      return {
        ok: false,
        status: resposta.status,
        mensagem: `Falha ao baixar da nuvem (HTTP ${resposta.status}). ${texto.slice(0, 200)}`.trim()
      };
    }

    if (!resposta.body) {
      return { ok: false, status: resposta.status, mensagem: 'Resposta da nuvem sem corpo.' };
    }

    const escrita = createWriteStream(caminhoDestino);
    const leitor = Readable.fromWeb(resposta.body as any);
    await new Promise<void>((resolve, reject) => {
      leitor.on('error', reject);
      escrita.on('error', reject);
      escrita.on('finish', () => resolve());
      leitor.pipe(escrita);
    });

    return { ok: true, status: resposta.status, mensagem: `Arquivo baixado para ${caminhoDestino}.` };
  } catch (erro: any) {
    return { ok: false, mensagem: `Falha de rede ao baixar da nuvem: ${erro?.message || erro}` };
  }
}

/** Lista objetos do bucket (prefixo opcional). */
export async function listarObjetosS3(
  prefixo = '',
  credenciais?: CredenciaisS3
): Promise<ResultadoS3 & { objetos: Array<{ chave: string; tamanho: number; dataModificacao?: string }> }> {
  const c = credenciais || credenciaisS3DoAmbiente();
  if (!nuvemS3Configurada(c)) {
    return { ok: false, mensagem: 'Cópia para a nuvem não configurada.', objetos: [] };
  }

  try {
    const caminho = `/${codificarRfc3986(c.bucket)}`;
    const consulta: Record<string, string> = { 'list-type': '2' };
    if (prefixo) consulta.prefix = prefixo;

    const hashCorpo = sha256Hex('');
    const assinatura = assinarRequisicaoS3({
      metodo: 'GET',
      caminho,
      consulta,
      hashCorpo,
      accessKey: c.accessKey,
      secretKey: c.secretKey,
      regiao: c.regiao
    });

    const url = `${c.endpoint}${caminho}?${queryStringCanonica(consulta)}`;
    const resposta = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: assinatura.authorization,
        'x-amz-date': assinatura.amzDate,
        'x-amz-content-sha256': hashCorpo
      }
    });

    if (!resposta.ok) {
      const texto = await resposta.text().catch(() => '');
      return {
        ok: false,
        status: resposta.status,
        mensagem: `Falha ao listar a nuvem (HTTP ${resposta.status}). ${texto.slice(0, 200)}`.trim(),
        objetos: []
      };
    }

    const xml = await resposta.text();
    const objetos: Array<{ chave: string; tamanho: number; dataModificacao?: string }> = [];
    const regex = /<Contents>([\s\S]*?)<\/Contents>/g;
    let achado: RegExpExecArray | null;
    while ((achado = regex.exec(xml)) !== null) {
      const bloco = achado[1];
      const chave = /<Key>([\s\S]*?)<\/Key>/.exec(bloco)?.[1] || '';
      const tamanho = Number(/<Size>([\s\S]*?)<\/Size>/.exec(bloco)?.[1] || '0');
      const data = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(bloco)?.[1] || undefined;
      if (chave) objetos.push({ chave, tamanho, dataModificacao: data });
    }

    return { ok: true, status: resposta.status, mensagem: `${objetos.length} objeto(s) encontrado(s).`, objetos };
  } catch (erro: any) {
    return { ok: false, mensagem: `Falha de rede ao listar a nuvem: ${erro?.message || erro}`, objetos: [] };
  }
}
