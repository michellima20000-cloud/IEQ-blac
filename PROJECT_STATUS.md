# Projeto IEQ - Status do Sistema

## Produção
- Frontend (Vercel): https://ieq-blac.vercel.app
- Vitrine pública: https://ieq-blac.vercel.app/vitrine/ieq-cidade-nova
- API (Render): https://ieq-black.onrender.com (`GET /api/v1/health` → 200)
- Vitrine pública (API): https://ieq-black.onrender.com/api/v1/publico/vitrine/:slug

## ⚠️ Incidente de 09/12/2026 — Postgres do Render inacessível
- **Sintoma:** `GET /api/v1/health` → `{"status":"ok","database":"error"}` e a vitrine pública
  respondia **HTTP 500**. Diagnóstico: `Can't reach database server at dpg-dbn6eq3bc2fs738m3t4g-a:5432`.
- **Causa:** a instância Postgres do plano gratuito do Render (expira em ~30 dias) ficou
  indisponível — **não é falha de código**.
- **O que o código passou a fazer:**
  - erro de banco → **HTTP 503** `{"error":"BancoIndisponivel"}` + `Retry-After` (nunca 500 nem mensagem técnica);
  - vitrine pública mostra "temporariamente indisponível" com botão **Tentar novamente**;
  - painel do Pastor ganhou a aba **Segurança** (backup + saúde do sistema);
  - backup passou a ser **copiado para a nuvem** (bucket R2/B2) — o disco do Render é efêmero;
  - backup criptografado no **formato OpenSSL** (`Salted__` + PBKDF2), restaurável com o
    comando documentado no README (antes os backups da API **não** eram restauráveis assim).
- **Ação pendente (painel do Render):** recriar o Postgres, atualizar `DATABASE_URL` com a
  connection string **externa**, rodar `POST /api/v1/setup-db/sync` e restaurar o último backup
  do bucket. Runbook completo no README.

## Status do Build (frontend)
```
$ npm run build
  ✓ 1592 modules transformed
  ✓ PWA v0.21.2 - generateSW
  ✓ precache 17 entries
```

## Status dos Testes (backend)
```
$ npm test
  ✓ 115 testes passando
  ✓ 53 suites
  ✓ 0 falhas
  ✓ 0 cancelamentos
```

Áreas cobertas pelos testes:
- RBAC e isolamento multi-tenant (inclusive falha fechada sem vínculo de rede/célula)
- Segurança: `SETUP_SECRET` (rotas de manutenção), restrição de perfil `ADM`, aprovação de mídia
- Leader Network: edição/exclusão de relatórios fechados
- Auth & JWT
- Backup (criptografia AES-256-CBC + PBKDF2 no formato OpenSSL, round-trip, formato legado) e cópia off-site (SigV4 validado contra o vetor oficial da AWS)
- Resiliência: banco inacessível → 503 amigável (sem vazar host/porta)
- Armazenamento
- Mídia, aprovação, calendário e vitrine
- Vitrine pública por slug (conteúdo publicado, agenda futura e rota sem autenticação)
- Upload de mídia (campo "arquivo"/"arquivos", normalização, MIME real) e vídeo (pedaços, Range, rota pública)


## 🎬 Vídeo para a vitrine (upload de arquivo)
- **Diagnóstico:** o backend convertia o vídeo inteiro em base64 dentro do JSON;
  a memória da API (Render free, 512 MB) estourava e o upload voltava com 502
  a partir de ~20 MB (15 MB funcionavam, 20 MB caíam).
- **Correção:**
  1. o upload vai para o **disco** (`multer.diskStorage`) — a API não segura o vídeo na memória;
  2. o vídeo é lido em **pedaços de 4 MB** e gravado na tabela `midia_arquivo_partes`;
  3. o arquivo é servido em fluxo por `GET /api/v1/midia/:id/arquivo`, com **Range**;
  4. nada de base64 no JSON nem na resposta da API.
- **Rota pública:** conteúdo PUBLICADO é público (vitrine compartilhável);
  pendente/devolvido exige usuário da mesma igreja (`Bearer` ou `?token=`).
  O router fica em `midia/arquivo.publico.routes.ts`, montado **antes** do router de
  células (que exige token em todos os caminhos).
- **MIME real** detectado pelos bytes: MP4, MOV (QuickTime), WebM, AVI e OGG.
- Limite de **50 MB**.
- **Validado em produção (13/11/2026):** 1 MB, 10 MB, 25 MB e 45 MB → 201 OK;
  download público 200 com os bytes idênticos e Range respondendo 206.

## 🗄️ Onde ficam os arquivos da vitrine (regra do projeto)
**Nenhum arquivo é embutido como texto base64.** Fotos, vídeos e logo ficam gravados
como bytes no Postgres e são servidos pela API:

| arquivo | tabela | rota |
| :--- | :--- | :--- |
| Foto / Banner / Aviso com imagem | `midia_arquivo_partes` | `GET /api/v1/midia/:id/arquivo` |
| Vídeo | `midia_arquivo_partes` | `GET /api/v1/midia/:id/arquivo` (Range) |
| Logo da igreja | `arquivos_igreja` | `GET /api/v1/logo/:igrejaId` |

- `arquivoUrl` guarda só o caminho (`/midia/<id>/arquivo`); o front resolve com `urlMidia()`.
- Migração automática no boot: mídias e logos antigos em base64 viram bytes no banco.
- **Efeito medido em produção:** resposta da vitrine pública **3.207.616 → ~1.400 bytes**;
  `/publico/visual/:slug` **340.960 → 164 bytes**.

## 🔗 Vitrine Pública (link compartilhável sem login)
- Rota pública: `GET /api/v1/publico/vitrine/:slug` (sem autenticação, cache de 60s)
- Frontend público: `/vitrine/<slug>` (ex.: `/vitrine/ieq-cidade-nova`) com rewrite SPA em `frontend/vercel.json`
- Regras: só conteúdo PUBLICADO; agenda com eventos futuros; nenhum dado de células/membros/visitantes/relatórios
- Identificador tolerante: `ieq-cidade-nova`, `IEQ Cidade Nova`, `ieq_cidade_nova`, `ieq-sede`
- Botões "Copiar"/"Abrir" na aba Visual (Mídia) e no painel de Aprovações (Pastor)
- Testes: `backend/tests/vitrine_publica.node.mjs` (8 testes)

## Segurança e Manutenção (atualização)
- **`SETUP_SECRET`**: `GET /api/v1/setup-db` e `POST /api/v1/admin/bootstrap` exigem o segredo (`x-setup-secret`); sem ele as rotas ficam desabilitadas (503).
- **JWT**: obrigatório em produção (mín. 16 caracteres); em dev, se ausente, segredo aleatório por processo (nunca fixo no código). Credencial Redis removida do código.
- **ADM**: só o Administrador concede/altera perfil `ADM` (Pastor não escala privilégios).
- **RBAC**: líder de rede/célula sem vínculo é bloqueado (falha fechada); perfil `MIDIA` sem acesso a listagens de células/redes.
- **`render.yaml`**: serviço `ieq-black`, `healthCheckPath` `/api/v1/health`, `FRONTEND_URL=https://ieq-blac.vercel.app`, segredos em `sync: false` no painel do Render e `SETUP_SECRET` gerado. Credenciais anteriormente versionadas devem ser rotacionadas.

## Retenção, Armazenamento e Backup (atualização)
- **Prazo de retenção de fotos**: configurável pelo Pastor (1–365 dias, padrão 60) — `GET/PATCH /configuracoes/retencao` (`PASTOR`/`ADM`). Job de limpeza usa o prazo configurado (corrigido typo que quebrava a limpeza).
- **Armazenamento**: métricas calculadas com dados reais do banco (`midia_arquivo_partes`, `arquivos_igreja`, fotos de relatórios).
- **Backup**: rotina diária (1x ao dia) gera dump real (pg_dump ou exportação JSON das tabelas, sem bytes binários das partes), criptografa em **AES-256-CBC + PBKDF2 no formato OpenSSL** (`Salted__`), grava em disco, **envia cópia para o bucket S3 (R2/B2)** e aplica a **retenção real no disco** (antes os `.enc` antigos nunca eram apagados).
- **Cópia off-site**: cliente S3 próprio (assinatura SigV4 via `node:crypto`, sem SDK novo) — upload em streaming do arquivo criptografado + listagem do bucket. Sem `CLOUD_S3_*` configurado o sistema avisa (o backup fica só no disco efêmero).
- **Painel Segurança (Pastor)**: nova aba com último backup, horas desde o backup, situação da cópia na nuvem e saúde do sistema (API/banco). `GET /configuracoes/backup/status` (PASTOR/ADM).

## Correções aplicadas (backend + frontend)
- **Banco fora do ar**: erros de conexão do Prisma/Postgres viram **HTTP 503** `BancoIndisponivel` com mensagem amigável e `Retry-After` (antes: HTTP 500 com mensagem técnica e vazamento do host do banco).
- **Vitrine pública indisponível**: mostra "temporariamente indisponível" com botão "Tentar novamente" (sem quebrar a página).
- **ADM**: a aba "Gerenciar igreja" voltou a funcionar — `/midia/pendentes`, `/midia/:id/aprovar` e `/midia/:id/devolver` aceitam ADM (o serviço bloqueava só PASTOR e o `Promise.all` do painel quebrava inteiro).
- **Painel ADM**: o card de backup exibia "desconhecido" ( lia campos que não existiam no backend) — agora mostra status, último backup e cópia na nuvem.
- **Mídia**: upload em disco com limpeza de temporários; aprovação respeita o campo "precisaAprovacao" (quando desmarcado publica direto, quando marcado vai para o Pastor); MIDIA edita só o próprio conteúdo; await no delete; Range/sufixo e Content-Length corretos no streaming; autorização antes de metadados.
- **Painéis**: relatórios (Pastor/Rede) sem `fotoUrl` base64 no payload — fotos carregadas sob demanda por URL assinada.
- **Frontend**: seleção de arquivo de mídia corrigida (stale state) com `accept image/*,video/*`; sessão expirada encerra ao falhar refresh; slider de retenção ligado à API; status real do membro; erros de carregamento exibidos; correção de listeners PWA; imports mortos removidos (`Copy`/`ExternalLink` no PastorView).
- **Swagger**: YAML corrigido (descrição com `:` entre aspas).
- **Docker/Deploy**: frontend mapeado para porta 80 do nginx; Dockerfile do front com `npm run build`; `render.yaml` alinhado ao serviço real (com `CLOUD_S3_*` em `sync: false`).

## Qualidade do Code
- Frontend: TypeScript/Vite build - SEM ERROS
- Backend: `tsc --noEmit` - SEM ERROS
- Node.js com expressividade completa
- JSX syntax: Correta em todos os componentes
- RBAC protection: Implementada corretamente
- Conditional rendering: Sintaxe válida
- Vitrine: botões removidos sobre foto; metadados agora só aparecem quando não há imagem (ou em overlay ao passar o mouse)
- Vitrine pública: página independente de login, com logo/cores/layout do Estúdio de Personalização e visualizador ampliado das imagens
- PastorView: cards de estatísticas (Células Ativas, Membros Ativos, Novos Visitantes, Frequência Média) agora possuem onClick para abrir detalhes
- Painel lateral de células: width reduzido (w-24), padding reduzido (p-1) e botão fechar menor (h-10), agora ocupa o mínimo espaço lateral da tela

## Deploy
- **Vercel (frontend)**: https://ieq-blac.vercel.app (auto-deploy via GitHub no push em `main`; CLI exige login local).
- **Render (API)**: https://ieq-black.onrender.com — blueprint em `render.yaml`. Variáveis sensíveis configuradas no painel do Render.
- **Docker local**: `docker compose up -d --build` (`frontend` exposto em `${FRONTEND_PORT:-80}:80`).

## Observações
- Para rodar o backend localmente com banco real é necessária a *connection string externa* do Postgres do Render (o host interno não é acessível fora da rede do Render).
- Lacunas conhecidas (próximas rodadas): retenção de fotos de relatório não apaga o base64 guardado no banco; líder de célula não tem histórico/edição de relatório (envio duplica); upload múltiplo de mídia é no-op; exclusão de igreja (ADM) não tem botão na tela; link "Copiar/Abrir" da vitrine só existe na aba Visual da equipe de Mídia.