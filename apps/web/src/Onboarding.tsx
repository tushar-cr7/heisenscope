const tests = `- name: Run tests
  id: tests
  run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=junit.xml`;
const upload = `- uses: tushar-cr7/heisenscope/actions/upload@v0.1.0
  if: \${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  with:
    token: \${{ secrets.HEISENSCOPE_UPLOAD_TOKEN }}
    test-outcome: \${{ steps.tests.outcome }}
    framework: vitest`;

/** How a repository gets its results here. The full guide is docs/integrations/github-actions.md. */
export function Onboarding() {
  return (
    <details className="onboarding">
      <summary>Set up your own repository</summary>
      <ol>
        <li>Ask the administrator to register your repository. There is no sign-up: you receive an upload token for your workflow and a read token for this page. Public repositories with Jest or Vitest only.</li>
        <li>In the GitHub repository settings, add the secret <span className="mono">HEISENSCOPE_UPLOAD_TOKEN</span> and the variable <span className="mono">HEISENSCOPE_API_URL</span>, and give the job <span className="mono">env: HEISENSCOPE_API_URL: {"${{ vars.HEISENSCOPE_API_URL }}"}</span>.</li>
        <li>Let your test step write a JUnit report and give it an ID. For Vitest:<pre>{tests}</pre><span className="quiet">Jest needs the <span className="mono">jest-junit</span> reporter with file attributes; see the guide.</span></li>
        <li>Upload after it, also when tests fail:<pre>{upload}</pre><span className="quiet">After publication, pin the reviewed full commit SHA for v0.1.0. Leave out <span className="mono">framework</span> for Jest.</span></li>
        <li>Push a few times, then enter the read token above. A label needs evidence: until a commit has run more than once, most tests stay unknown.</li>
      </ol>
      <p className="quiet">Failure messages are uploaded after best-effort redaction. Keep secrets out of test output.</p>
    </details>
  );
}
