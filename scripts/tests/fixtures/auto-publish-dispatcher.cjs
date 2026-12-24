const fixture = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const lookups = [];
const dispatches = [];
const github = {
  rest: {
    pulls: {
      get: async params => {
        lookups.push(params);
        // The test varies these fields to check that only an open same-repo PR is dispatched.
        return {
          data: {
            state: fixture.state,
            head: {
              repo: fixture.headRepo && { full_name: fixture.headRepo },
              sha: fixture.headSha,
            },
          },
        };
      },
    },
    actions: {
      createWorkflowDispatch: async params => {
        // Capture the exact inputs without starting a real workflow.
        dispatches.push(params);
      },
    },
  },
};
const core = {
  getInput: name => (name === fixture.inputName ? "[42]" : ""),
  info: () => {},
  notice: () => {},
};
const context = { repo: { owner: "redhat-developer", repo: "rhdh-plugin-export-overlays" } };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

new AsyncFunction("github", "context", "core", "setTimeout", fixture.script)(
  github,
  context,
  core,
  callback => callback(), // Skip the workflow's two-second throttle between PRs.
)
  .then(() => process.stdout.write(JSON.stringify({ lookups, dispatches })))
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
