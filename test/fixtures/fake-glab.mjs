// Stand-in for `glab` in pipeline tests: records its arguments and stdin; `mr list` finds no MR,
// `mr create` prints an MR URL the way glab does, with text around it.
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
let input = '';
if (argv.includes('--description-file')) for await (const c of process.stdin) input += c;
appendFileSync(process.env.FAKE_GLAB_LOG, JSON.stringify({ argv, input }) + '\n');
if (argv[1] === 'list') console.log('[]');
if (argv[1] === 'create') console.log('!17 feat: x (change/add-export)\n https://gitlab.example.test/acme/app/-/merge_requests/17\n');
