# B-Project command line

Run the checked-out CLI from the repository root after installing the locked dependencies. To show help for a company import, run the following command.

```sh
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts company import --help
```

Review the package contents, destination company and account before performing an import. Company exports can contain confidential material. Share them only with authorized recipients.

## Security: safe invocation for content-bearing arguments

Use the local command above, or a programmatic process call with an argument array and shell interpretation disabled. Pass each title, description and path as an inert `argv` element. Avoid running input through a package script that interpolates the argument into a shell command.

The compatibility CLI can also be invoked as `npx paperclipai` when that specific package is intended. This may download a different release. For B-Project, use the local checkout to keep the CLI and server on the same revision.

The guidance check permits only exact, fixed lifecycle commands in package-script examples. Any command with a substituted value or without a matching allowlist entry is an offender.

### Offline and air-gapped use

Use the local checkout with dependencies already installed. For a separately verified compatibility package already available in the npm cache, `npx --offline paperclipai` prevents a network fetch. If the required version is unavailable, obtain a reviewed offline package before proceeding.
