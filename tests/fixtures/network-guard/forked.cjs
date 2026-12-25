// Forked by tests/no-outside-network.test.ts.
fetch("http://192.0.2.1/")
  .catch((e) => console.log(e.cause.message))
  .finally(() => process.disconnect?.());
