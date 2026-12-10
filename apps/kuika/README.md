# @freehighlander/kuika — optional FH-KUIKA module

Kuika-inspired productization layer (workbench, blueprints, role marketplace, routines,
connector hub, knowledge explorer, routing studio, Core execution bridge). It is **optional**.

## Boundary

```text
core (contracts, control-plane, model-runtime, web, ...)   <-- never imports kuika
                        ^
                        |  depends on
                   apps/kuika
```

- The core dashboard (`@freehighlander/web`) exposes a generic `DashboardModule` hook; this
  package mounts its routes through `createFhKuikaWebModule()`.
- A core workspace declaring a dependency on `@freehighlander/kuika` fails `npm run check:dependencies`.
- Authority is unchanged: every execution path still goes through the Core capability / policy gates.

## Layout

| Path                | Contents                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| `src/web`           | dashboard routes + UI, catalogs, knowledge, routing, workflow studio (was `apps/web/src/kuika-*`) |
| `src/control-plane` | Core execution bridge, connector invocation, routine dispatch (was `apps/control-plane`)          |
| `src/contracts`     | Kuika request/validation contracts (was `packages/contracts`)                                     |
| `src/model-runtime` | availability-only runtime failover (was `packages/model-runtime`)                                 |
| `docs/`             | roadmap, UX, enterprise identity boundary                                                         |

## Run

```bash
npm run build
npm run kuika:start   # core dashboard + FH-KUIKA module, http://127.0.0.1:4310
npm run dashboard:start   # core dashboard only
```
