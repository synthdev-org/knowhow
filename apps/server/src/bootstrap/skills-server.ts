// Serves the agent skill that ships with each image, so self-hosted customers
// can download the copy matching their server version. "/" redirects to the
// admin UI; everything else is a 404. No request path ever reaches the disk.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

const SKILL_PATH = "/skills/knowhow/SKILL.md";

export function createSkillsServer(options: { skillFile: string }): { server: Server; close: () => Promise<void> } {
  // Read once at startup: a missing file fails the boot, not every request.
  const skill = readFileSync(options.skillFile);

  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === SKILL_PATH) {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" });
      res.end(skill);
    } else if (path === "/") {
      res.writeHead(302, { location: "/admin/" });
      res.end();
    } else {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
    }
  });

  return {
    server,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
