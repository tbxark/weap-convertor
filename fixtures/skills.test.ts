import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Skills are shipped to agents as instructions; they must stay in sync with the CLI they describe.
const root = path.resolve(import.meta.dirname, '..');
const skillsDir = path.join(root, 'skills');
const cliDir = path.join(root, 'apps/cli/src');

const cliSource = readdirSync(cliDir)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => readFileSync(path.join(cliDir, f), 'utf8'))
  .join('\n');
const commands = new Set([...cliSource.matchAll(/\.command\('([a-z-]+)/g)].map((m) => m[1]));

const skills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory()
      ? markdownFiles(path.join(dir, d.name))
      : d.name.endsWith('.md')
        ? [path.join(dir, d.name)]
        : [],
  );
}

describe('skills', () => {
  it('ships the documented skill set', () => {
    expect(skills.sort()).toEqual([
      'weapp-analyze',
      'weapp-migrate',
      'weapp-migrate-api',
      'weapp-migrate-component',
      'weapp-migrate-page',
      'weapp-migrate-refactor',
      'weapp-migrate-sync',
      'weapp-migrate-verify',
    ]);
  });

  for (const name of skills) {
    describe(name, () => {
      const file = path.join(skillsDir, name, 'SKILL.md');
      const text = readFileSync(file, 'utf8');
      const files = markdownFiles(path.join(skillsDir, name));

      it('has valid frontmatter', () => {
        const match = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
        expect(match, 'frontmatter').not.toBeNull();
        expect(match![1]).toBe(name);
        expect(match![2].length).toBeGreaterThan(80);
        expect(match![2].length).toBeLessThanOrEqual(1024);
        expect(match![2]).toMatch(/\bUse (when|for)\b/);
      });

      it('is written in English', () => {
        for (const f of files)
          expect(readFileSync(f, 'utf8'), f).not.toMatch(
            /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/,
          );
      });

      it('links only to existing files and skills', () => {
        for (const f of files) {
          const body = readFileSync(f, 'utf8');
          for (const [, target] of body.matchAll(/\]\(([^)#]+)\)/g))
            expect(existsSync(path.resolve(path.dirname(f), target!)), `${f} -> ${target}`).toBe(
              true,
            );
          for (const [ref] of body.matchAll(/\bweapp-(?:analyze|migrate(?:-[a-z]+)?)\b/g))
            expect(skills, `${f} mentions ${ref}`).toContain(ref);
        }
      });

      it('only uses commands and flags the CLI defines', () => {
        for (const f of files) {
          const body = readFileSync(f, 'utf8');
          for (const [, command] of body.matchAll(/(?:^|`)weapp-convertor ([a-z]+)/gm))
            expect(commands, `${f}: weapp-convertor ${command}`).toContain(command);
          for (const [flag] of body.matchAll(/(?<![\w-])--[a-z][a-zA-Z-]*/g)) {
            // --help is built in; the others are git and tsc flags.
            if (
              ['--help', '--name-status', '--others', '--exclude-standard', '--noEmit'].includes(
                flag,
              )
            )
              continue;
            const defined = [flag, flag.replace(/^--no-/, '--')].some((option) =>
              new RegExp(`[' ,]${option}[ '>]`).test(cliSource),
            );
            expect(defined, `${f}: ${flag}`).toBe(true);
          }
        }
      });
    });
  }
});
