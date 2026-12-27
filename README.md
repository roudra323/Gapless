# Gapless

[![CI](https://github.com/roudra323/Gapless/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/roudra323/Gapless/actions/workflows/ci.yml)

**Gapless copies every token transfer from an Ethereum blockchain into a database, and never loses or repeats one, even when servers crash, networks drop, or the chain rewrites its own history.**

It is a **DevOps and observability** project. The app is deliberately small; the engineering around it is the point: Kubernetes, Terraform for AWS, CI/CD, monitoring, alerting, and tests that break the system on purpose.

![Grafana dashboard of Gapless running on a local Kubernetes cluster](docs/images/dashboard.png)

_The project's Grafana dashboard, running on a local Kubernetes cluster with live traffic. The spike in the lag panel is a real outage: the database was switched off for one minute. The API returned errors during that minute, and everything recovered by itself._

## At a glance

- **Survives failure, with proof.** 18 chaos tests kill processes, cut connections and rewrite the chain in CI. Each recovery scenario ends by comparing the database with the chain, event by event.
- **Runs on Kubernetes.** One Helm chart with autoscaling, health probes, network policies and non-root images. `make kind-up` builds the whole platform on a laptop.
- **Observable.** Prometheus metrics, a Grafana dashboard, centralized logs in Loki, and 8 unit-tested alerts, each with a runbook.
- **AWS as code.** VPC, EKS, RDS, ECR, IAM and Secrets Manager in Terraform, applied and destroyed on every infra PR against a local AWS emulator, for $0.
- **Automated delivery checks.** 8 GitHub Actions jobs cover code, contracts, images, Kubernetes manifests and Terraform.

> **Status:** Phase 9a done. The full AWS stack is in Terraform and tested against the emulator; it has not run on a real AWS account yet. Next: 9b, the real AWS run and the deploy pipeline. Roadmap: [`docs/01`](docs/01-overview-and-roadmap.md).

**Contents:** [Failure demo](#watch-it-fail-and-recover) · [Architecture](#architecture) · [How it stays correct](#how-it-stays-correct) · [Observability](#observability) · [AWS](#infrastructure-as-code-aws) · [CI/CD](#cicd) · [Tech stack](#tech-stack) · [Run it](#run-it) · [Docs](#docs)

## Watch it fail and recover

![Animated Grafana panels: the lag grows while the database is off, then drops back when it returns](docs/images/outage-recovery.gif)

_The database is switched off for one minute while transfers keep arriving. The indexer gives up its writer lock (**Leader: NO**) and the lag climbs past the alert line. When the database returns, the indexer takes the lock back, continues from its checkpoint, and the lag drops to normal. Rendered from the recorded Prometheus data._

A longer outage, measured on the same local cluster:

| Step          | What happened                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| **Failure**   | Database off for 6 min 40 s. Kubernetes restarted the indexer during the outage.                                |
| **Detection** | The critical `IndexerNoLeader` alert fired.                                                                     |
| **Recovery**  | The indexer resumed at the block after its checkpoint and wrote all 1,078 missed transfers in one 240 ms batch. |
| **Proof**     | `verify` compared the database with the chain: 1,959 of 1,959 transfers, 0 missing, 0 duplicates.               |

![Prometheus alerts page with IndexerNoLeader firing](docs/images/alert-firing.png)

That restart was a finding, not a feature: the indexer had no timeout on its database connection attempts, so it hung until the liveness probe killed it. No data was at risk, but recovery was slower than it should be. The timeout is now in place, and the `db-unreachable` chaos test covers it.

### What breaks, and how it recovers

Every scenario below runs in CI against a real `anvil` chain and a real Postgres (Testcontainers), through small TCP/HTTP fault proxies.

| Failure                                               | Recovery                                                                    |
| ----------------------------------------------------- | --------------------------------------------------------------------------- |
| Process killed in the middle of a batch               | The open transaction rolls back; restart resumes from the checkpoint.       |
| WebSocket dropped, or open but silent (stalled)       | Polling keeps indexing; the stall rule drops the socket and reconnects.     |
| No WebSocket configured                               | Poll-only mode, same result.                                                |
| RPC returns 429, 500 or resets                        | Retry with backoff; the batch size adapts.                                  |
| A lagging node behind a load balancer (empty results) | The checkpoint never moves past the height the node really has.             |
| The provider rejects a large `getLogs` range          | The range halves until it fits.                                             |
| Chain reorg, including deeper than the rewind window  | Hash check, rewind, re-index; old rows deleted, new rows in.                |
| Two indexers at once                                  | One holds the lock and writes; kill it and the other takes over.            |
| Database unreachable, with no answer at all           | Connection attempts time out and repeat; it catches up from the checkpoint. |
| `SIGTERM` during a batch                              | The batch commits or rolls back fully, exit 0 within the timeout.           |

The list and the test setup: [`docs/06-testing.md`](docs/06-testing.md).

## Architecture

```mermaid
flowchart LR
  subgraph Chain["Ethereum chain (anvil locally)"]
    T[MockToken ERC-20]
  end
  RPC[(RPC provider<br/>HTTP + WS)]
  T --- RPC

  subgraph K8s["Kubernetes (kind locally, EKS on AWS)"]
    GW[Gateway API<br/>Envoy Gateway]
    API[api Deployment<br/>2+ replicas, HPA]
    IDX[indexer Deployment<br/>1 replica, Recreate]
    MIG[migrate Job<br/>Helm hook]
    PROM[Prometheus]
    AM[Alertmanager]
    ALLOY[Alloy]
    LOKI[(Loki)]
    GRAF[Grafana]
  end

  PG[(PostgreSQL<br/>RDS on AWS)]
  CHAT((Discord))

  User((Client)) --> GW --> API
  API --> PG
  IDX -- "eth_getLogs (HTTP)" --> RPC
  IDX -. "newHeads (WS), trigger only" .-> RPC
  IDX --> PG
  MIG --> PG
  PROM -- scrape /metrics --> API
  PROM -- scrape /metrics --> IDX
  PROM --> AM --> CHAT
  ALLOY -- pod logs --> LOKI
  GRAF --> PROM
  GRAF --> LOKI
```

| Part      | What it does                                                                                                         |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| `indexer` | Pulls `Transfer` logs in confirmed block ranges and writes them to Postgres. Exactly one writer, enforced by a lock. |
| `api`     | Read-only REST API (NestJS): recent transfers, transfers by address (cursor pagination), indexer stats.              |
| `migrate` | Drizzle SQL migrations, run as a Helm pre-install/pre-upgrade hook Job.                                              |
| Platform  | Envoy Gateway, kube-prometheus-stack, Loki + Alloy, metrics-server, HPA and PDB, all from one Helm chart and `make`. |

Details: [`docs/02-architecture.md`](docs/02-architecture.md).

## How it stays correct

**The checkpoint in the database is the truth, and the WebSocket is only a doorbell.** A new-block notification only wakes the indexer up; what to fetch always comes from the checkpoint. A lost or late notification can never cause a gap, and a poll timer covers a broken doorbell.

This is what happens when the process is killed in the middle of its work:

```mermaid
sequenceDiagram
  participant C as Chain (RPC)
  participant I as Indexer
  participant P as PostgreSQL

  I->>P: read checkpoint (block 100)
  I->>C: get transfers for blocks 101–150
  C-->>I: events
  I->>P: BEGIN, insert events
  Note over I: process killed
  P-->>P: no COMMIT, so everything rolls back
  Note over I: Kubernetes restarts the Pod
  I->>P: read checkpoint (still block 100)
  I->>C: get transfers for blocks 101–150 again
  C-->>I: same events
  I->>P: BEGIN, insert events, checkpoint = 150, COMMIT
  Note over C,P: nothing lost, nothing repeated
```

The rules behind it ([`docs/03`](docs/03-indexer-design.md)):

- **No gaps:** ranges are contiguous from the checkpoint; a failed range is retried, never skipped.
- **No duplicates:** a primary key on `(chain_id, tx_hash, log_index)` plus `INSERT … ON CONFLICT DO NOTHING`.
- **Atomic progress:** the events and the checkpoint commit in the **same transaction**.
- **Single writer:** a Postgres advisory lock; a second indexer waits and takes over when the leader dies.
- **Reorg-safe:** a reorg is when the chain replaces its latest blocks. Only blocks behind a confirmation depth are indexed, and a block-hash check rewinds and re-indexes if the chain still changes under it.

## Observability

- **Metrics:** the indexer (chain head, processed block, lag, batches, reorgs, leader, WebSocket state, RPC calls) and the API (requests, latency, database query time), scraped by Prometheus.
- **Alerts:** 8 rules, unit-tested with `promtool` and routed by Alertmanager to Discord. Each links to its section in [`docs/runbooks.md`](docs/runbooks.md).
- **Dashboard:** provisioned from the repo: indexer health, RPC, API, platform and logs.
- **Logs:** structured JSON, collected by Alloy into Loki, searchable in Grafana next to the metrics.

**Autoscaling under load.** `make load` runs k6 against the API. In this run, 113,534 requests (about 490 per second) finished with 0 failures and a p95 latency of 8 ms, while the autoscaler grew the API from 2 to 5 Pods:

![Grafana panels during the load test: request rate, latency, and API replicas growing from 2 to 5](docs/images/autoscaling.png)

Details: [`docs/09-observability.md`](docs/09-observability.md).

## Infrastructure as code (AWS)

Terraform in [`infra/terraform`](infra/terraform) describes the whole AWS environment ([`adr/0003`](docs/adr/0003-aws-eks-envoy-gateway.md)):

- VPC with public node subnets and private database subnets (no NAT Gateway, to keep cost low).
- EKS with a Spot managed node group, access entries and **EKS Pod Identity** roles for External Secrets Operator and the AWS Load Balancer Controller.
- RDS for PostgreSQL in the private subnets, reachable only from the cluster security group; the master password is managed by AWS.
- ECR repositories (immutable tags, scan on push), Secrets Manager entries, and a **GitHub OIDC** deployer role (no long-lived keys in CI).
- A budget alarm, and state in S3 with native S3 locking.

Every infra PR runs `terraform fmt`, `validate`, `tflint`, then a full **apply and destroy against [Floci](https://github.com/floci-io/floci)**, a local AWS emulator that starts real k3s and Postgres containers. The code is tested for $0 before it ever touches a real account ([`adr/0004`](docs/adr/0004-floci-local-aws-emulator.md)).

## CI/CD

GitHub Actions ([`docs/08`](docs/08-ci-cd.md)), with jobs that run only when their paths change:

| Job           | What it checks                                                         |
| ------------- | ---------------------------------------------------------------------- |
| `quality`     | oxlint, Prettier, `tsc`                                                |
| `unit`        | Vitest unit tests                                                      |
| `integration` | Indexer and API against anvil + Postgres (Testcontainers)              |
| `chaos`       | The failure scenarios above                                            |
| `contracts`   | `forge test` for the Solidity token                                    |
| `images`      | Docker builds for both apps (distroless, non-root), 200 MB size budget |
| `manifests`   | `helm lint --strict`, kubeconform, `promtool` rule tests               |
| `terraform`   | `fmt`, `validate`, `tflint`, then apply + destroy on Floci             |

All actions and images are pinned by commit SHA or digest, and Renovate keeps them current. Commit messages are checked locally by lefthook and commitlint.

## Tech stack

| Area          | Choice                                                                      |
| ------------- | --------------------------------------------------------------------------- |
| App           | Node.js 24, TypeScript, NestJS, viem, Drizzle ORM, PostgreSQL 18, pino, Zod |
| Chain         | Foundry (Solidity, anvil, forge), OpenZeppelin ERC-20                       |
| Containers    | Docker (multi-stage, distroless, non-root), Docker Compose                  |
| Kubernetes    | kind, Helm 4, Gateway API with Envoy Gateway, HPA, PDB, metrics-server      |
| Observability | Prometheus, Alertmanager, Grafana, Loki, Alloy, k6 for load tests           |
| Cloud and IaC | AWS (EKS, RDS, ECR, IAM, Secrets Manager), Terraform, tflint, Floci         |
| CI            | GitHub Actions, Renovate, lefthook, commitlint                              |

Versions and the rules for choosing them: [`docs/04`](docs/04-tech-stack-and-versions.md).

## Run it

Needs Node 24, pnpm (Corepack), Docker, and Foundry. For the cluster: kind, kubectl and Helm. For the infra: Terraform.

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # static checks and unit tests
pnpm test:integration && pnpm test:chaos   # real chain + Postgres in containers
```

**Full stack in Docker Compose** (Postgres, anvil, migrate, indexer, API). Deploy the token and send transfers as in [`contracts/README.md`](contracts/README.md), set `TOKEN_ADDRESS` in `.env` (copy `.env.example`), then:

```bash
docker compose --profile app up -d --build --wait
curl -s localhost:3000/v1/transfers | head
```

**Local Kubernetes** with the whole monitoring stack:

```bash
make kind-up          # kind cluster, Envoy Gateway, Prometheus, Grafana, Alertmanager, Loki, Alloy
make kind-deploy      # build the images, load them into kind, helm upgrade --install
make port-forward     # Grafana, Prometheus, Alertmanager on localhost
make load             # k6 against the Gateway; watch the HPA scale the API
make kind-down
```

**AWS infrastructure, locally and for free:**

```bash
make tf-check         # fmt, validate, tflint
make floci-apply      # start Floci, create the state bucket, apply envs/dev
make floci-destroy && make floci-down
```

## Docs

| Doc                                      | Topic                                              |
| ---------------------------------------- | -------------------------------------------------- |
| [01](docs/01-overview-and-roadmap.md)    | Overview, demo, roadmap and current phase          |
| [02](docs/02-architecture.md)            | Architecture, repo layout, data model, API, config |
| [03](docs/03-indexer-design.md)          | Indexer design and invariants                      |
| [04](docs/04-tech-stack-and-versions.md) | Tech stack, version policy, banned tools           |
| [05](docs/05-coding-conventions.md)      | Coding conventions                                 |
| [06](docs/06-testing.md)                 | Testing, including the chaos scenarios             |
| [07](docs/07-infrastructure.md)          | Docker, Kubernetes, Helm, Terraform, Floci         |
| [08](docs/08-ci-cd.md)                   | CI/CD                                              |
| [09](docs/09-observability.md)           | Metrics, alerts, dashboards, logs                  |
| [runbooks](docs/runbooks.md)             | One runbook per alert                              |
| [adr/](docs/adr/)                        | Architecture decision records                      |

Contributor and agent rules: [`CLAUDE.md`](CLAUDE.md).

## Author

Built by **Asir Shahriar Roudra**: [portfolio](https://roudra323.vercel.app/) · [GitHub](https://github.com/roudra323)
