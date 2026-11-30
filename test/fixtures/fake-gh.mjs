// Stand-in for `gh` in pipeline tests: records its arguments and stdin; `pr view` finds no PR,
// `pr create` prints a PR URL.
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
let input = '';
if (argv.includes('--body-file')) for await (const c of process.stdin) input += c;
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ argv, input }) + '\n');
if (argv[0] === 'pr' && argv[1] === 'view') process.exit(1);
if (argv[0] === 'pr' && argv[1] === 'create') console.log(`https://github.com/acme/app/pull/${argv[argv.indexOf('--head') + 1].length}`);
