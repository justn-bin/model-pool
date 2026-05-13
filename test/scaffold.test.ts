import { createScaffoldServer } from "../src/server.js";

describe("model-pool scaffold", () => {
  it("creates an http server", () => {
    const server = createScaffoldServer();
    expect(server.listening).toBe(false);
    server.close();
  });
});
