import assert from 'node:assert/strict';
import test from 'node:test';
import { applyToolExposure, selectTurnModules } from '../src/runtime/dynamic-assembly.ts';

test('selectTurnModules detects discord, github_reports, and schedules', () => {
  const mods = selectTurnModules({
    prompt: 'Check the Discord Omni-UI thread for new bugs and compare with GitHub issues every morning at 9am',
    historyCount: 2,
  });
  assert.ok(mods.has('discord'));
  assert.ok(mods.has('github_reports'));
  assert.ok(mods.has('schedules'));
});

test('selectTurnModules skips first_conversation on Quick chats and honors attachments', () => {
  const mods = selectTurnModules({
    prompt: 'what is in this file?',
    botName: 'Quick · ab12',
    historyCount: 0,
    hasAttachments: true,
  });
  assert.ok(!mods.has('first_conversation'));
  assert.ok(mods.has('files_workspace'));
});

test('selectTurnModules carries modules forward on short follow-ups', () => {
  const mods = selectTurnModules({
    prompt: 'yes check #5',
    prevUserPrompt: 'check GitHub issues and Discord reports',
    historyCount: 2,
  });
  assert.ok(mods.has('github_reports'));
  assert.ok(mods.has('discord'));
});

test('applyToolExposure keeps task direct, prioritizes core GH/report/discord tools, and demotes unused built-ins', () => {
  const names = [
    'send_message', 'ask_user', 'nod_tool_search', 'react_to_message', 'task',
    'edit', 'write', 'bash', 'codemode', 'memory',
    'list_dms', 'add_reaction', 'gh_list_pulls', 'gh_get_file', 'gh_list_commits', 'gh_search_issues',
    'list_guilds', 'list_channels', 'read_messages', 'gh_list_repos', 'gh_list_issues', 'gh_get_issue',
    'queue_investigation', 'get_report', 'list_reports',
  ];
  const preEager = /^(send_message|ask_user|nod_tool_search|react_to_message|task|edit|write|bash|codemode|memory)$/;
  const tools = names.map((name) => ({
    name,
    eager: preEager.test(name),
    ...(preEager.test(name) ? {} : { deferred: { namespace: 'mcp', description: name } }),
  }));

  const out = applyToolExposure(tools, new Set(['discord', 'github_reports']), 12, '');
  const byName = new Map(out.map((t) => [t.name, t]));

  // task stays direct even when team_bots module is NOT selected
  assert.equal(byName.get('task')?.eager, true);
  assert.equal(byName.get('task')?.deferred, undefined);

  // Core report/GH/discord tools are promoted even when placed at the end of the array
  for (const name of ['list_reports', 'get_report', 'queue_investigation', 'gh_list_issues', 'gh_get_issue', 'gh_list_repos', 'list_guilds', 'list_channels', 'read_messages']) {
    assert.equal(byName.get(name)?.eager, true, `expected ${name} to be eager`);
    assert.equal(byName.get(name)?.deferred, undefined, `expected ${name} deferred removed`);
  }

  // Lower-priority matched tools stay deferred with verbatim guide attached
  for (const name of ['gh_get_file', 'gh_list_commits', 'gh_search_issues']) {
    assert.equal(byName.get(name)?.eager, false, `expected ${name} to stay deferred`);
    assert.ok(byName.get(name)?.deferred?.guide, `expected ${name} to keep deferred.guide`);
  }

  // Unused pre-eager built-ins are demoted to deferred
  for (const name of ['edit', 'write', 'bash', 'codemode', 'memory']) {
    assert.equal(byName.get(name)?.eager, false, `expected ${name} to be demoted`);
    assert.ok(byName.get(name)?.deferred, `expected ${name} to gain deferred metadata`);
  }
});
