import { mkdir, appendFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { EmailAdapter } from "payload";

export const localEmailOutbox = (): EmailAdapter<void> => () => ({
  name: "local-email-outbox",
  defaultFromAddress: "playground@example.test",
  defaultFromName: "TypeID Playground",
  sendEmail: async (message) => {
    const file = resolve(process.cwd(), "data/email-outbox/messages.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await appendFile(
      file,
      `${JSON.stringify({ at: new Date().toISOString(), to: message.to, subject: message.subject, html: message.html, text: message.text })}\n`,
    );
  },
});
