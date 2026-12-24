// A catalog preparation worker that never finishes and never reports progress (#867 round 4 stall limit).
globalThis.setInterval(() => { /* stuck */ }, 1000);
