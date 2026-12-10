`formatDate(d)` in src/date.mjs must return YYYY-MM-DD (UTC) with zero-padded month and day; today months/days below 10 are not padded. Fix it; `node --test` must pass.
