// 在电脑上运行。读取官方 CC0 CSV 或 .csv.zst，生成独立的离线单文件。
import { createReadStream, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = new URL('index.html', import.meta.url);
const output = fileURLToPath(new URL('Kindle-chess-expanded.html', source));
const html = readFileSync(source, 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
const context = { window: {}, document: {} };
const end = script.indexOf('})();', script.indexOf('window.IC = {'));
if (end < 0) throw Error('找不到国际象棋引擎');
runInNewContext(script.slice(0, end + 5), context);
const engine = context.window.IC;
const original = Array.from({length: engine.PUZZLE_COUNT}, (_, i) => engine.puzzleAt(i));
const seen = new Set(original.map(p => p[0].split(' ').slice(0, 4).join(' ')));
const url = 'https://database.lichess.org/lichess_db_puzzle.csv.zst';
const path = process.argv[2];

async function inputStream() {
  if (path) return createReadStream(path);
  console.log('正在下载 Lichess 题库，压缩数据会边下载边处理。');
  const response = await fetch(url);
  if (!response.ok) throw Error('HTTP ' + response.status);
  return Readable.fromWeb(response.body);
}

function validLine(fen, moves) {
  const pos = engine.parseFen(fen);
  if (!pos) return false;
  for (const step of moves.split(' ')) {
    const move = engine.uciToMove(pos, step);
    if (!move) return false;
    engine.makeMove(pos, move);
  }
  return true;
}

// 每 200 分一档，600 以下、3000 以上各归到相邻档。高分档分配更多题。
const buckets = Array.from({length: 12}, () => []);
function collect(line) {
  const [, fen, moves, rawRating, deviation, popularity, plays, themes] = line.split(',');
  const rating = Number(rawRating);
  if (!Number.isInteger(rating) || rating < 400 || rating > 4000 || !themes) return;
  const bucket = buckets[Math.min(11, Math.max(0, Math.floor((rating - 600) / 200)))];
  if (bucket.length >= (rating >= 2000 ? 1300 : 700)) return;
  if (Number(deviation) > 100 || Number(popularity) < 70 || Number(plays) < 30) return;
  if (!/^[prnbqkPRNBQK1-8/]+ [wb] [KQkq-]+ (?:-|[a-h][36]) [0-9]+ [0-9]+$/.test(fen)) return;
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?( [a-h][1-8][a-h][1-8][qrbn]?)+$/.test(moves)) return;
  const key = fen.split(' ').slice(0, 4).join(' ');
  if (seen.has(key) || moves.split(' ').length % 2 || !validLine(fen, moves)) return;
  seen.add(key);
  const category = /promotion/i.test(themes) ? 3 : /mate/i.test(themes) ? 0 : /endgame/i.test(themes) ? 2 : 1;
  const level = Math.min(3, Math.max(0, Math.floor((rating - 600) / 400)));
  bucket.push([fen, moves, rating, category, level, '']);
}

async function build() {
  const stream = await inputStream();
  async function readLines(data) {
    const lines = createInterface({ input: data, crlfDelay: Infinity });
    for await (const line of lines) collect(line);
  }
  if (path && !path.endsWith('.zst')) {
    await pipeline(stream, readLines);
  } else {
    // 官方压缩包可能包含多帧和可跳过的帧头。
    const child = spawn('zstd', ['-dc'], {stdio: ['pipe', 'pipe', 'inherit']});
    try {
      const [[code]] = await Promise.all([
        once(child, 'close'),
        pipeline(stream, child.stdin),
        pipeline(child.stdout, readLines)
      ]);
      if (code !== 0) throw Error('zstd 解压失败');
    } finally {
      child.kill();
    }
  }
  const puzzles = original.concat(...buckets).sort((a,b) => a[2] - b[2]);
  if (puzzles.length === original.length) throw Error('未找到通过校验的新题，原文件已保留');
  const start = html.indexOf('var PUZZLE_BLOCKS = [');
  const stop = html.indexOf('var cachedBlock =', start);
  if (start < 0 || stop < 0) throw Error('找不到内置题库');
  const blocks = [];
  for (let i = 0; i < puzzles.length; i += 64) {
    const rows = puzzles.slice(i, i + 64).map(([fen, moves, rating, category, level, tags]) =>
      String(rating).padStart(4, '0') + category + level + fen + '|' + moves + '|' + tags);
    blocks.push(JSON.stringify(rows.join('~')));
  }
  const result = html.slice(0, start) + 'var PUZZLE_BLOCKS = [\n' + blocks.join(',\n') +
    '\n];\nvar PUZZLE_COUNT = ' + puzzles.length + ';\n' + html.slice(stop);
  const temp = output + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temp, result, { flag: 'wx' });
    renameSync(temp, output);
  } finally {
    rmSync(temp, {force: true});
  }
  console.log(output, puzzles.length, '题，最高分', puzzles[puzzles.length - 1][2]);
}

build().catch(error => {
  console.error('扩充失败', error.cause?.message || error.message);
  process.exitCode = 1;
});
