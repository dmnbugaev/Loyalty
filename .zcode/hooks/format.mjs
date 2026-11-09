import { execFileSync } from 'node:child_process';

let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (data += chunk));
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(data);
    const file = input?.tool_input?.file_path ?? '';
    const projectDir =
      process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    if (
      typeof file === 'string' &&
      /\.(ts|mts|cts|json|md|ya?ml)$/.test(file) &&
      !file.includes('node_modules') &&
      !file.includes('/.git/')
    ) {
      execFileSync('npx', ['prettier', '--write', '--log-level', 'silent', file], {
        cwd: projectDir,
        stdio: 'ignore',
        timeout: 15000,
      });
    }
  } catch {
    // Форматирование не должно ломать сессию — любые ошибки игнорируем
  }
  process.exit(0);
});
