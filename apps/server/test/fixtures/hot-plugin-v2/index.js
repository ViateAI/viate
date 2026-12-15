import { marker } from "./version.js";

export const plugin = {
  id: "hot-plugin",
  register(ctx) {
    ctx.registerProvider({
      id: "hot-plugin",
      credentialsForm: [{ key: "token", label: "Token", kind: "secret" }],
      async chatCompletions() {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return reply(marker);
      },
    });
  },
};

export default plugin;

function reply(marker) {
  const text = JSON.stringify({ id: `hot-${marker}`, choices: [{ message: { role: "assistant", content: marker } }] });
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
  };
}
