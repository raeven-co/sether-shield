// Builds dist/ as a TEST build: it also trusts the throwaway licence key in
// test/.cache and the local issuer. Never package this (package.mjs refuses).
// Run: node test/build-test.mjs
import { execFileSync } from 'node:child_process';
import { testBuildEnv } from './pro-fixture.mjs';

execFileSync(process.execPath, ['build.mjs'], { stdio: 'inherit', env: { ...process.env, ...testBuildEnv() } });
