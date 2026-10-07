import { defineDynamic, defineTool } from 'eve/tools';
import { z } from 'zod';
import { executeShell, shellBudget } from '../../lib/shell.mjs';

export default defineDynamic({ events: {
  'step.started': () => {
    const budget = shellBudget();
    if (budget.phase === 'finalize') return null;
    return defineTool({
      description: `Execute a shell command in the isolated candidate workspace /candidate. Remaining execution time: ${budget.remainingMs}ms. Each complete command has at most ${budget.commandBudgetMs}ms, including subprocesses and output streaming. Reserve the final 45000ms to provide a concise truthful final response; tools are unavailable then. Run bounded smoke tests, terminate and wait for servers you start, and redirect output when intentionally backgrounding a process.`,
      inputSchema: z.object({ command: z.string().min(1).max(32_768) }),
      async execute({ command }) { return executeShell(command); },
    });
  },
} });
