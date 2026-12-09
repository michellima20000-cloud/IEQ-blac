# ⛪ IEQ - Sistema de Gestão de Células, Mídia e Relatórios

Sistema completo e desacoplado para igrejas com suporte a multi-tenant, gestão de células e redes, fluxo de aprovação de mídia, armazenamento dos arquivos **como bytes no PostgreSQL** e cópia do backup criptografado para um bucket privado na nuvem (Cloudflare R2 / Backblaze B2), com PWA mobile-first em React + Vite.

---

## 🏗️ Arquitetura

- **Backend**: Node.js + Express + TypeScript, Prisma ORM, PostgreSQL, Redis (cache/rate limit opcional).
- **Frontend**: React + Vite + Tailwind CSS + PWA (Mobile-first), consumindo exclusivamente a API REST.
- **Arquivos da vitrine** (fotos, vídeos e logo): gravados como **bytes no PostgreSQL** (tabelas `midia_arquivo_partes` e `arquivos_igreja`) e servidos pela API em streaming (com `Range` para vídeo). Nenhum base64 no JSON.
- **Backup**: dump real do banco, criptografado com **AES-256-CBC + PBKDF2** (formato compatível com `openssl enc`) e copiado para um bucket S3-compatível (R2/B2), que sobrevive à troca do container.
- **Agendamento**: rotina diária embutida na API (backup + expurgo de fotos vencidas), com execução no boot e a cada 24h.

> **Nota de honestidade:** o `StorageService` (MinIO) e o `QueueManager` (BullMQ) existem no código como camadas de compatibilidade/abstrações, mas **não são o caminho real dos arquivos** hoje: fotos, vídeos e logos vão para o banco e as tarefas rodam no agendador interno da API. O `docker-compose.yml` sobe MinIO/Redis para uso futuro e para o backup em contêiner.

---

## ⚠️ AVISO IMPORTANTE SOBRE O RENDER (Plano Gratuito)

> **Atenção:** No plano gratuito do Render.com, os containers têm sistema de arquivos efêmero (não há volume persistente) e entram em modo sleep após inatividade. Por esse motivo, **o plano gratuito do Render serve EXCLUSIVAMENTE para demonstração e testes efêmeros**. Para produção com retenção de dados, fotos e backups, utilize um servidor VPS próprio (ex: Hetzner, DigitalOcean, Linode, AWS EC2, Oracle Cloud Free Tier) executando Docker e Docker Compose com volumes persistentes.

### Deploy no Render (`render.yaml`)
- Serviço `ieq-black`, `healthCheckPath: /api/v1/health`, `FRONTEND_URL=https://ieq-blac.vercel.app`.
- Segredos (`DATABASE_URL`, `REDIS_URL`, `UPSTASH_REDIS_REST_*`, `BACKUP_ENCRYPTION_KEY`, `CLOUD_S3_*`) devem ser definidos no **painel do Render** (`sync: false`); `SETUP_SECRET`, `JWT_SECRET` e `JWT_REFRESH_SECRET` são gerados pelo Render.
- **Desenvolvimento local:** o `DATABASE_URL` interno do Render não é acessível fora da rede do Render; para rodar localmente com banco real, use a *connection string externa* do Postgres no painel do Render.

### 🆘 Quando o Postgres do Render fica inacessível
O plano gratuito do Render expira o Postgres em ~30 dias. Se a API responder **HTTP 503** com `{"error":"BancoIndisponivel"}` (e `GET /api/v1/health` mostrar `"database":"error"`), o banco caiu — **não é bug do código**.

**Como recuperar (painel do Render):**
1. Criar/recriar o Postgres no painel do Render e copiar a **connection string externa**.
2. Atualizar `DATABASE_URL` do serviço `ieq-black` com essa string e salvar (dispara redeploy).
3. Sincronizar o schema (sem apagar dados): `POST /api/v1/setup-db/sync` com o header `x-setup-secret`.
4. Restaurar os dados do último backup:
   ```bash
   cd backend
   node --experimental-strip-types scripts/restaurar-backup.mjs --nuvem backups/<arquivo>.sql.enc \
     --chave "$BACKUP_ENCRYPTION_KEY" --banco "<DATABASE_URL>"
   ```
5. Conferir `GET /api/v1/health` → `"database":"ok"`.

**Enquanto o banco está fora do ar:** a vitrine pública e o login respondem **503 com mensagem amigável** e as telas mostram "Tentar novamente" (nenhum dado é perdido; o sistema volta sozinho quando a conexão voltar).

---

## 🚀 Como Rodar Localmente

### Pré-requisitos
- [Docker](https://docs.docker.com/get-docker/) e [Docker Compose](https://docs.docker.com/compose/) instalados.

### 1. Clonar o repositório
```bash
git clone https://github.com/michellima20000-cloud/IEQ-blac.git
cd IEQ-blac
```

### 2. Configurar o arquivo `.env`
Copie o modelo de variáveis de ambiente:
```bash
cp .env.example .env
```
Edite o arquivo `.env` gerando chaves secretas para `JWT_SECRET`, `JWT_REFRESH_SECRET` e `BACKUP_ENCRYPTION_KEY` (32 caracteres).

### 3. Iniciar todos os serviços
```bash
docker compose up -d
```
Isso iniciará automaticamente:
- **Frontend PWA**: `http://localhost:80`
- **Backend API**: `http://localhost:3001` (Healthcheck em `/health`)
- **MinIO Console**: `http://localhost:9001` (Credenciais: `ieqminio` / `ieqminio123`)
- **PostgreSQL**: Porta 5432 interna
- **Redis**: Porta 6379 interna
- **Backup Diário**: Agendador interno com retenção de 7 dias

---

## 🌐 Como Publicar em um Servidor com Docker (Produção VPS)

Para subir o sistema em uma VPS (Ubuntu/Debian) com Docker sem serviços pagos:

1. **Instalar Docker e Docker Compose na VPS**:
```bash
curl -fsSL https://get.docker.com -o get-docker.sh && sh get-docker.sh
```

2. **Clonar o projeto e configurar o ambiente**:
```bash
git clone https://github.com/michellima20000-cloud/IEQ-blac.git /opt/ieq
cd /opt/ieq
cp .env.example .env
nano .env # configure senhas fortes e chaves de 32 chars
```

3. **Subir com Docker Compose**:
```bash
docker compose up -d --build
```

4. **Verificar os status e healthchecks**:
```bash
docker compose ps
```
Todos os serviços (`ieq_backend`, `ieq_frontend`, `ieq_postgres`, `ieq_redis`, `ieq_minio` e `ieq_backup`) devem constar como `healthy` ou `running`.

---

## 👑 Como Criar o Primeiro Usuário Pastor

Para inicializar a primeira igreja e criar o pastor administrador:

### Opção 1: Via Seed do Prisma (Recomendado)
```bash
docker compose exec backend npx prisma db seed
```
Isso cria a **Igreja Matriz** (`ieq-cidade-nova`) e os usuários iniciais:
- **Pastor**: `pastor@ieq.com` / `Pastor@123`
- **Administrador**: `admin@ieq.com` / `Pastor@123`
- **Rede**: `rede.jovens@ieq.com` · **Célula**: `celula.jovens1@ieq.com` · **Mídia**: `midia@ieq.com`

> ⚠️ Troque essas senhas no primeiro acesso (o seed é apenas para ambiente novo).

### Opção 2: Via API REST direta
Faça uma requisição `POST /api/v1/auth/setup-pastor` enviando:
```json
{
  "nome": "Pastor Presidente",
  "email": "pastor@ieq.org.br",
  "senha": "SuaSenhaSegura123!",
  "igrejaNome": "Igreja do Evangelho Quadrangular",
  "cidade": "Sua Cidade"
}
```
> Esse endpoint **não existe** nesta versão. Para criar o primeiro administrador (ADM) use
> `POST /api/v1/admin/bootstrap` (protegido por `x-setup-secret`) ou rode o seed acima.

---

## ☁️ Como Configurar a Nuvem (Cloudflare R2 ou Backblaze B2 Gratuito)

Ambos os provedores oferecem planos gratuitos generosos compatíveis com a API S3 (10 GB no B2 ou 10 GB/mês no R2).

### No Cloudflare R2:
1. Acesse o painel da Cloudflare > **R2 Object Storage**.
2. Crie um bucket privado (ex: `ieq-backup-nuvem`).
3. Gere um **API Token** com permissão de Leitura e Escrita.
4. Adicione ao seu `.env`:
```env
CLOUD_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
CLOUD_S3_BUCKET=ieq-backup-nuvem
CLOUD_S3_ACCESS_KEY=<ACCESS_KEY_ID>
CLOUD_S3_SECRET_KEY=<SECRET_ACCESS_KEY>
```

## ☁️ Como Configurar a Nuvem (Cloudflare R2 ou Backblaze B2 Gratuito)

Ambos os provedores oferecem planos gratuitos generosos compatíveis com a API S3 (10 GB no B2 ou 10 GB/mês no R2).

> **No Render isto é obrigatório:** o disco do container é efêmero e o backup some a cada deploy.
> A API envia o backup criptografado para o bucket por HTTP (assinatura SigV4, sem SDK externo).

### No Cloudflare R2:
1. Acesse o painel da Cloudflare > **R2 Object Storage**.
2. Crie um bucket privado (ex: `ieq-backup-nuvem`).
3. Gere um **API Token** com permissão de Leitura e Escrita.
4. Adicione ao seu `.env`:
```env
CLOUD_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
CLOUD_S3_BUCKET=ieq-backup-nuvem
CLOUD_S3_ACCESS_KEY=<ACCESS_KEY_ID>
CLOUD_S3_SECRET_KEY=<SECRET_ACCESS_KEY>
CLOUD_S3_REGION=auto
```

### No Backblaze B2:
1. Acesse o Backblaze B2 > **Buckets** > **Create a Bucket** (Marque como **Private**).
2. Vá em **Application Keys** e crie uma chave com acesso ao bucket criado.
3. Adicione ao seu `.env`:
```env
CLOUD_S3_ENDPOINT=https://s3.<regiao>.backblazeb2.com
CLOUD_S3_BUCKET=ieq-backup-nuvem
CLOUD_S3_ACCESS_KEY=<keyID>
CLOUD_S3_SECRET_KEY=<applicationKey>
CLOUD_S3_REGION=<regiao>
```

---

## 🛡️ Como Restaurar um Backup

Os backups do PostgreSQL são gerados diariamente (1x ao dia), criptografados com **AES-256-CBC + PBKDF2** e copiados para o bucket da nuvem.

### 1. Descriptografar e Restaurar o Banco de Dados
O arquivo gerado pela API usa o **mesmo formato do OpenSSL** (`Salted__` + PBKDF2), então o comando abaixo funciona direto:

```bash
# 1. Descriptografe o arquivo (o nome é backup_ieq_<data-hora>.sql.enc)
openssl enc -d -aes-256-cbc -pbkdf2 \
  -in ./backups/backup_ieq_2026-12-09T00-00-00-000Z.sql.enc \
  -out ./backups/backup_restaurado.sql \
  -k "SUA_BACKUP_ENCRYPTION_KEY_32_CHARS"

# 2. Restaure o dump SQL no PostgreSQL
psql "$DATABASE_URL" < ./backups/backup_restaurado.sql
```

> Backups antigos (antes de 09/12/2026) usavam a chave derivada com `sha256` e **não** têm o cabeçalho `Salted__`:
> restaure-os com `openssl enc -d -aes-256-cbc -md sha256 -S <IV_EM_HEX>` ou pelo endpoint interno da API
> (`BackupService.descriptografar` ainda reconhece o formato legado).

### 2. Baixar o backup que está na nuvem
```bash
# R2 (rclone)
rclone copy remote:ieq-backup-nuvem/backups ./backups
# ou AWS CLI
aws s3 cp s3://ieq-backup-nuvem/backups/ ./backups --endpoint-url https://<ACCOUNT_ID>.r2.cloudflarestorage.com
```

### 3. Onde ficam os arquivos da igreja
Fotos, vídeos e logos **não** ficam em arquivos soltos: eles são gravados como bytes no PostgreSQL
(tabelas `midia_arquivo_partes` e `arquivos_igreja`) e voltam junto com o dump do banco.
Por isso, **restaurar o dump do banco já restaura a vitrine inteira** (fotos, vídeos e logo).

### 4. Script de restauração (tudo em um comando)
```bash
cd backend

# listar backups locais e os que estão na nuvem
node --experimental-strip-types scripts/restaurar-backup.mjs --listar

# restaurar de um arquivo local
node --experimental-strip-types scripts/restaurar-backup.mjs \
  --arquivo ./backups/backup_ieq_2026-12-09T00-00-00-000Z.sql.enc \
  --chave "$BACKUP_ENCRYPTION_KEY" --banco "$DATABASE_URL"

# restaurar direto do bucket (baixa, descriptografa e aplica)
node --experimental-strip-types scripts/restaurar-backup.mjs \
  --nuvem backups/backup_ieq_2026-12-09T00-00-00-000Z.sql.enc \
  --chave "$BACKUP_ENCRYPTION_KEY" --banco "$DATABASE_URL"
```
O script usa o `psql` para aplicar o dump (`--somente-descriptografar` gera o `.sql` sem tocar no banco).

---

## 🔐 Segurança e Manutenção

- **`SETUP_SECRET`**: protege as rotas de manutenção `GET /api/v1/setup-db` e `POST /api/v1/admin/bootstrap` (header `x-setup-secret`). Sem esse valor configurado, as rotas ficam desabilitadas (503).
- **JWT**: em produção `JWT_SECRET` e `JWT_REFRESH_SECRET` são obrigatórios (mín. 16 caracteres). Em desenvolvimento, se ausentes, o backend gera um segredo aleatório por processo (nunca fixo no código).
- **Perfil ADM**: só o Administrador do sistema pode conceder/alterar perfil `ADM`; o Pastor não pode escalar privilégios.
- **Isolamento (RBAC)**: líder de célula/rede sem vínculo não recebe acesso amplo — a validação falha fechada.

## 🧪 Execução de Testes Automatizados

O backend possui suíte de testes de permissão/RBAC, segurança (segredo de manutenção, ADM, RBAC sem vínculo), autenticação, trava de relatórios, módulo de mídia (upload, vídeo, aprovação), retenção/backup/armazenamento, vitrine pública, resiliência com banco fora do ar e backup off-site na nuvem, sem dependências externas:

```bash
cd backend
npm test
# ou a lista completa:
node --experimental-strip-types --test tests/permissions.node.mjs tests/auth_usuarios.node.mjs tests/celulas_relatorios.node.mjs tests/midia_aprovacao.node.mjs tests/midia_upload.node.mjs tests/midia_video.node.mjs tests/storage_limpeza.node.mjs tests/vitrine_publica.node.mjs tests/seguranca_regras.node.mjs tests/resiliencia_banco.node.mjs tests/backup_nuvem.node.mjs
```
**Resultado esperado:** 115 testes passando, 53 suites, 0 falhas.

### Upload de mídia para a vitrine
- O app envia o arquivo no campo **`arquivo`** e a API usa **`arquivos`**: o back aceita **os dois** nomes (`backend/src/utils/upload.ts`), evitando o erro *"Unexpected file field"*.
- Upload em **disco** (`multer.diskStorage`) com limpeza automática dos temporários após o processamento.
- Se a opção *"Requer aprovação do pastor antes de publicar"* for marcada, o conteúdo entra como **PENDENTE** para aprovação do Pastor; se desmarcada (padrão), é **PUBLICADO** diretamente na vitrine.
- Sem a biblioteca `sharp` (Docker), o arquivo original é salvo com o **MIME real** (JPEG/PNG/WebP/MP4) — nunca rotulado como `image/webp` — para o navegador exibir a imagem na vitrine.

### Vídeo para a vitrine (arquivo enviado, não link)
- O **vídeo é gravado em pedaços de 4 MB** no banco (tabela `midia_arquivo_partes`), **sem base64 no JSON**.
- O upload vai para o **disco** e é lido em fluxo: a API nunca segura o vídeo inteiro na memória.
- O arquivo é servido por **`GET /api/v1/midia/:id/arquivo`**, com suporte a **Range** (incluindo sufixo) e MIME real (MP4, MOV, WebM, AVI, OGG).
- **Quem pode acessar:** conteúdo **PUBLICADO** é público (vitrine compartilhável); pendente/devolvido só para usuário da mesma igreja (header `Bearer` ou `?token=`). A autorização é verificada antes de expor metadados do arquivo.
- Limite de **50 MB** por arquivo.

### Onde ficam os arquivos (regra do projeto)
**Nenhum arquivo é embutido como texto base64 no banco ou no JSON.** Tudo que é postado na vitrine fica gravado como bytes no Postgres e é servido pela API:

| arquivo | onde fica | como é servido |
| :--- | :--- | :--- |
| Foto / Banner / Aviso com imagem | `midia_arquivo_partes` (pedaços de 4 MB) | `GET /api/v1/midia/:id/arquivo` |
| Vídeo | `midia_arquivo_partes` (pedaços de 4 MB) | `GET /api/v1/midia/:id/arquivo` (com Range) |
| Logo da igreja | `arquivos_igreja` | `GET /api/v1/logo/:igrejaId` |

- O campo `arquivoUrl` guarda **apenas o caminho** do arquivo (ex.: `/midia/<id>/arquivo`); o front vira URL absoluta em `urlMidia()` (`frontend/src/api/client.ts`).
- Mídias antigas que ainda estavam como base64 são migradas automaticamente no boot da API.
- As listas do painel (Pastor/Rede) não embutem a foto do relatório em base64: o front carrega sob demanda via URL assinada.
- Efeito: a resposta da vitrine pública caiu de **3,2 MB para ~1 KB** (as imagens passam a ser baixadas pela API, com cache).


---

## 🗂️ Retenção, Armazenamento e Backup

- **Prazo de retenção das fotos de relatórios**: configurável pelo Pastor (1–365 dias, padrão 60). Endpoints: `GET /configuracoes/retencao` e `PATCH /configuracoes/retencao` (`{ "prazoRetencaoFotosDias": <n> }`, perfis `PASTOR`/`ADM`). O job de limpeza usa esse prazo; o relatório permanece intacto.
- **Métricas de armazenamento**: espaço utilizado calculado a partir dos dados reais no banco (`midia_arquivo_partes`, `arquivos_igreja` e fotos de relatórios).
- **Backup**: rotina diária (1x ao dia) gera dump real do banco (via `pg_dump` quando disponível; caso contrário, exportação JSON das tabelas, sem bytes binários das partes de arquivo), criptografa com **AES-256-CBC + PBKDF2** (formato OpenSSL), grava em disco (`BACKUP_DIR` ou `./backups`), **envia uma cópia para o bucket S3 (R2/B2)** e aplica a retenção no disco (arquivos `.enc` antigos são apagados).
- **Painel de Segurança (Pastor/Admin)**: aba "Segurança" com o último backup, há quantas horas, situação da cópia na nuvem e a saúde do sistema (API e banco de dados). Endpoints: `GET /configuracoes/backup/status` (PASTOR/ADM) e `GET /health` (público).

## 🔗 Vitrine Pública (link compartilhável sem login)

Cada igreja pode divulgar seus avisos, banners, vídeos e a agenda de eventos por um link público, **sem exigir conta ou senha**:

```
https://<dominio>/vitrine/ieq-cidade-nova
```

- **Onde encontrar o link:** aba **Visual** (Estúdio de Personalização) da equipe de Mídia — com botão "Copiar" e "Abrir". O endereço segue o formato `/vitrine/<slug>` (ex.: `/vitrine/ieq-cidade-nova`).
- **Identificador (slug):** é o mesmo usado no login (ex.: `ieq-cidade-nova`). O sistema aceita variações de escrita (`IEQ Cidade Nova`, `ieq_cidade_nova`).
- **API pública:** `GET /api/v1/publico/vitrine/:slug` (sem autenticação), com cache de 60 segundos.
- **Segurança:** só conteúdo com status **PUBLICADO** aparece. Conteúdo pendente, rascunho ou devolvido nunca é exposto, e **nenhum** dado de células, membros, visitantes ou relatórios é exposto — a regra de isolamento do perfil MIDIA continua valendo.
- **Personalização:** a página pública usa o logo, as cores e o layout (Grade, Carrossel ou Lista) definidos no Estúdio de Personalização.
- **Deploy:** o `frontend/vercel.json` contém o *rewrite* SPA necessário para `/vitrine/:slug`; o nginx do Docker já faz fallback para `index.html`.

---

## 📋 Perfis de Acesso e Regras de Segurança

| Perfil | Acesso Permitido | Restrições Mandatórias |
| :--- | :--- | :--- |
| **CELULA** | Sua própria célula, cadastro de membros/visitantes e relatório semanal com câmera. | **Bloqueado** em células vizinhas e de outras redes. Relatório após fechado não pode ser editado. |
| **REDE** | Leitura de relatórios fechados com foto de sua rede, consolidado semanal e lista de pendências. | **Bloqueado** em redes alheias. Não edita membros de células. |
| **PASTOR** | Acesso global à igreja: indicadores, aprovação/devolução de mídia, gestão de usuários e alertas de backup. | Restrito aos dados da **sua própria igreja** (isolamento multi-tenant). |
| **MIDIA** | Upload de mídias/vídeos (50MB/YouTube), calendário, personalização visual e status de aprovação. | ⚠️ **PROIBIDO**: Zero acesso a células, membros, visitantes e relatórios. |
