import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { executeShell } from '../../lib/shell.mjs';

export default defineTool({
  description: 'Execute a shell command in the isolated candidate workspace /candidate. Read, write, build and test files there. Each command has a maximum of 60 seconds; output is bounded. Finish your work with a concise freeform summary.',
  inputSchema: z.object({ command: z.string().min(1).max(32_768) }),
  async execute({ command }) {
    return executeShell(command);
  },
});
