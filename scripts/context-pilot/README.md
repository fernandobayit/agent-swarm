# Piloto local de contexto por grupo

Use um checkout limpo e separado do fork, no commit aprovado de `feature/session-group-context`. O piloto não altera a configuração padrão. Deixe o Mac em repouso enquanto houver alerta de memória. Só faça pull, build ou execução local após autorização e com memória disponível.

O Compose é independente. Não combine com o Compose principal, com o overlay de login ou com o laboratório da porta 13000. Não use `up` diretamente. O lançador valida as imagens, cria identidades descartáveis e prepara os dados antes de iniciar os workers. Não requer credenciais de provedor.

## 1. Verificar a configuração sem subir serviços

Na raiz do checkout, use Python 3.9+ e Docker Compose v2 recente (renderização testada em 2.40.3). Use o mesmo terminal nos próximos passos. Confira o SHA completo com o aprovado.

```sh
git status --short
export REV="$(git rev-parse HEAD)"
echo "$REV"
export SOURCE=https://github.com/fernandobayit/agent-swarm
export PILOT_API_IMAGE="ghcr.io/fernandobayit/agent-swarm:$REV"
export PILOT_UI_IMAGE="ghcr.io/fernandobayit/agent-swarm-ui:$REV"
export PILOT_WORKER_IMAGE="ghcr.io/fernandobayit/agent-swarm-worker:$REV"
python3 -B scripts/context-pilot/pilot.py render
```

`render` usa somente `docker compose config --format json` em memória, com `--env-file /dev/null`. Não cria chaves, não baixa imagens e não precisa de um daemon. Recusa referências ausentes, `latest`, outro proprietário, repositório ou commit. Confere portas, rede privada, volumes, papéis, harness e flag. O arquivo Compose por si só não valida a origem das imagens.

## 2. Disponibilizar imagens locais

Escolha uma alternativa no Docker Desktop local. Use `linux/arm64` em Apple Silicon e `linux/amd64` em Intel. Para testar a outra arquitetura, repita separadamente quando houver recursos. Não publique imagens. Os nomes GHCR abaixo também servem como tags exclusivamente locais.

**Build local sequencial** com os Dockerfiles do fork, UI de login nativo e worker oficial slim com Codex.

```sh
export PLATFORM=linux/arm64
build_pilot_image() {
  docker buildx build --load --platform "$PLATFORM" \
    --label "org.opencontainers.image.source=$SOURCE" \
    --label "org.opencontainers.image.revision=$REV" "$@" .
}
build_pilot_image -f Dockerfile -t "$PILOT_API_IMAGE" &&
build_pilot_image -f Dockerfile.ui --build-arg VITE_LOCAL_WEB_AUTH=true -t "$PILOT_UI_IMAGE" &&
build_pilot_image -f Dockerfile.worker --target worker-slim -t "$PILOT_WORKER_IMAGE"
```

**Pull local** somente se os três pacotes desse SHA já tiverem sido publicados com as mesmas opções e rótulos. A existência desses pacotes não é presumida. Use apenas o acesso autorizado ao fork.

```sh
export PLATFORM=linux/arm64
docker pull --platform "$PLATFORM" "$PILOT_API_IMAGE" &&
docker pull --platform "$PLATFORM" "$PILOT_UI_IMAGE" &&
docker pull --platform "$PLATFORM" "$PILOT_WORKER_IMAGE"
```

## 3. Executar uma vez

Use um contexto Docker local via socket Unix, sem `DOCKER_HOST`. Reserve a porta 18473. Mantenha o checkout limpo e o arquivo `codex-double.mjs` legível pelo usuário do worker. A execução é descartável, cada chamada cria um novo projeto. O comando não compila nem baixa imagens.

```sh
python3 -B scripts/context-pilot/pilot.py run
```

O lançador verifica os rótulos OCI de origem e revisão. Registre os IDs locais e arquiteturas impressos para comparar repetições. Tags por SHA e rótulos não substituem atestação da cadeia de build. O projeto e o diretório privado `~/ctxpilot-<id>` são exclusivos. Os segredos ficam em arquivos locais com acesso restrito. Não envie o diretório, conteúdo de variáveis, cookies, inspeções completas ou logs brutos.

- Só a UI publica uma porta em `127.0.0.1:18473`. O nginx encaminha a API. API e runners usam rede interna, sem túnel ou credenciais externas. A API tem SQLite, armazenamento local e chaves próprios. Os workers têm tokens, IDs, nomes, volumes pessoais e sistemas de arquivos separados. Nenhum diretório de trabalho ou conta do host é montado.
- A API e ambos os runners recebem `SESSION_GROUP_CONTEXT=true`. O login local cria um único administrador sintético. O lançador cria os dois agentes e entrega a cada um somente seu token. A1 e A2 aderem a Alpha e B1 a Beta, com o mesmo dono. A1 recebe uma decisão aleatória de grupo e uma nota privada.
- Os processos oficiais `lead` e `worker` usam o adaptador Codex. Apenas o subprocesso de inferência é substituído por uma rotina determinística via `AGENT_SWARM_CODEX_RUNNER_ARGV`. `CRED_CHECK_DISABLE=1` vale só para este teste sem provedor. Não use o perfil para trabalho real. Não há inferência, OAuth ou avaliação do comportamento de um modelo.
- A2 delega AlphaChild via MCP, acompanha seu resultado e conclui. B1 espera A1 e A2. O mesmo worker que processou AlphaChild deve executar B1 sem encontrar a decisão em seu prompt ou na busca. A nota privada só aparece em A1.
- O operador de teste envia `alpha.txt` pela API como responsável de A1. A2 e AlphaChild precisam baixar os mesmos bytes via contexto. B1 não pode listar o arquivo e o acesso direto pelo contexto de B1 deve devolver 403. Isso testa uma entrega sintética em `local-fs`. Não exercita geração por um modelo, upload autônomo pelo token da tarefa ou armazenamento externo.
- Cada execução informa 1.000 tokens de entrada e 100 de saída sintéticos. A auditoria exige uma única linha por tarefa, com agente correto e custo positivo estimado pela API. Isso não representa uma fatura do provedor. O piloto não altera limites de gastos.
- O runner grava o provedor e conclui pela rota normal de finalização. Uma auditoria SQLite somente leitura verifica proprietário, origem da delegação, identidade do worker, provedor, época da execução, associação ao grupo, token pai e revogação dos quatro tokens de tarefa. O lançador repete as verificações do usuário após a execução. Só aceite o resultado com `PASS`. Respostas 403 para configuração secreta e telemetria de composição são esperadas com tokens restritos.

## 4. Saúde, inspeção e parada

Abra uma **janela com perfil de navegador novo** em http://localhost:18473. Cookies de localhost podem ser compartilhados entre portas. Use `pilot@example.invalid` e a senha descartável do arquivo privado `password`, sem imprimi-la. Abra Sessions e os IDs mostrados pelo lançador. Verifique também as respostas de saúde.

```sh
curl --noproxy '*' -fsS http://127.0.0.1:18473/healthz
curl --noproxy '*' -fsS http://127.0.0.1:18473/health
```

Em um terminal limpo, na mesma raiz do checkout, substitua o nome pelo projeto impresso. Use o mesmo procedimento em caso de erro ou timeout. O lançador deixa o piloto disponível para inspeção. A parada abaixo preserva os volumes.

```sh
project=ctxpilot-COLOQUE_O_ID
pilot_compose() {
  docker compose --env-file "$HOME/$project/compose.env" -p "$project" \
    -f docker-compose.context-pilot.yml "$@"
}
pilot_compose ps
pilot_compose down
```

Para descarte definitivo, confira o nome exato do piloto antes de optar por `pilot_compose down --volumes`. Remova somente o diretório privado correspondente depois de descartar os volumes. Não reutilize o projeto, as chaves ou o banco em outro teste.
