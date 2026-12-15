import { marker } from "./version.js";

export const plugin = {
  id: "fixture-versioned",
  register(ctx) {
    ctx.registerProvider({
      id: "fixture-versioned",
      async chatCompletions() {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: null,
          upstreamModel: marker,
        };
      },
    });
  },
};

export default plugin;
