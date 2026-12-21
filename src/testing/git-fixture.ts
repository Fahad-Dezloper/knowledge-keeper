/** Small real git repositories for tests, with commits by chosen authors. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIXED_PATH, findTool } from "../fixed-path.ts";

const GIT = findTool("git");

export interface Author {
  readonly name: string;
  readonly email: string;
}

export class GitFixture {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), "kk-git-")));

  constructor() {
    this.git(undefined, "init", "-q", "-b", "main");
  }

  git(author: Author | undefined, ...args: string[]): string {
    const who = author ?? { name: "Fixture", email: "fixture@example.invalid" };
    return execFileSync(GIT, args, {
      cwd: this.dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: FIXED_PATH,
        GIT_AUTHOR_NAME: who.name,
        GIT_AUTHOR_EMAIL: who.email,
        GIT_COMMITTER_NAME: who.name,
        GIT_COMMITTER_EMAIL: who.email,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  }

  /** Writes the files and commits them as `author`. Returns the new commit id. */
  commit(author: Author, message: string, files: Readonly<Record<string, string>>): string {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.dir, path)), { recursive: true });
      writeFileSync(join(this.dir, path), text);
      this.git(author, "add", "--", path);
    }
    this.git(author, "commit", "-q", "--allow-empty", "-m", message);
    return this.git(author, "rev-parse", "HEAD").trim();
  }
}
