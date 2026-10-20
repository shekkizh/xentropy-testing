import { defineInstructions } from 'eve/instructions';

// The caller supplies core's exact component prompt. Avoid a second authored policy.
export default defineInstructions({ content: '' });
