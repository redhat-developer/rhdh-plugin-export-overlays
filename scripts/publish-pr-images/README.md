# Publish PR images

This workspace is the trusted publisher for OCI archives built by the PR export
job. The `publish-images` job in `auto-publish-pr.yaml` checks out this source at
`job.workflow_sha` and runs it with Node 24. It installs no package dependencies
in the write-token job.

The job downloads `oci-images/images.tsv`. Each line names an archive and the
preview image reference to receive it:

```text
image-0001.oci.tar<TAB>ghcr.io/owner/repo/plugin:pr_42__1.0.0
```

The CLI reads `PR_NUMBER`, `EXPECTED_HEAD_SHA`, `IMAGE_PREFIX`, and `REPOSITORY`
from its environment. `GH_TOKEN` authenticates `gh api`, while the registry
login step supplies the credentials that `skopeo copy` uses to push. The CLI
checks all artifact names and destinations before copying, then checks that the
PR is still open at the approved commit immediately before each copy.
The job ensures `/usr/bin/gh` and `/usr/bin/skopeo` are present and not writable
by the runner. The CLI invokes those exact files and gives subprocesses a fixed
`/usr/bin:/bin` path.

From `scripts/`, run `vp check` and `vp test publish-pr-images/src/publish.test.ts`
after `vp install`.
