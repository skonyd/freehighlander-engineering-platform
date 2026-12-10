`parseDuration` in src/duration.mjs should turn strings like '1h30m', '45s', '2h', '1h2m3s' into seconds. Right now it ignores minutes. Fix it; `node --test` must pass.
