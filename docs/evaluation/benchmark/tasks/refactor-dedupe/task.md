src/report.mjs has two nearly identical functions. Refactor so the shared logic lives in one private helper, without changing behaviour or the exported API. `node --test` must still pass.
