import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";

import { MissingDependencyError } from "../errors.js";

export async function ensureCommandExists(command: string): Promise<void> {
  const pathValue = process.env.PATH ?? "";
  const directories = pathValue.split(":").filter(Boolean);

  for (const directory of directories) {
    try {
      await access(`${directory}/${command}`, constants.X_OK);
      return;
    } catch {
      continue;
    }
  }

  throw new MissingDependencyError(command);
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export async function runCommand(
  command: string,
  args: string[],
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(
        new Error(
          `Command failed: ${command} ${args.join(" ")}\n${stderr || stdout}`,
        ),
      );
    });
  });
}
