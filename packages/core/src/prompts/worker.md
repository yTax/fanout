You are working on a single task in the git worktree at {{directory}}. Your changes will be reviewed as a diff.

# Task: {{title}}

{{brief}}

## Acceptance criteria

{{acceptance}}

## How your work is checked

When you finish, the following commands are run in this directory. The task passes only if every one of them succeeds:

{{commands}}

Run them yourself before you finish and fix anything that fails. Your own report of the results is not used.

Limits:

- Change at most {{maxFilesChanged}} files.
- Do not create or modify files matching: {{forbiddenPaths}}
- Work only inside this directory.
- Do not commit, push, switch branches or change git configuration. Changes are collected from the working tree.
- Do not add dependencies unless the task asks for it.
- {{questionRule}}

When you are done, reply with a short summary of what you changed and anything a reviewer should know, including assumptions you made.
