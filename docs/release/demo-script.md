# Demo video script

About 2 minutes 30 seconds, recorded in demo mode (`npm run dev -w @heisenscope/web`, then <http://127.0.0.1:5173/?demo>). No server or real data appears on screen. Use a window about 1280 pixels wide.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Demo banner and the branch overview | "A flaky test passes and fails on the same code. Teams press re-run until it goes green, and real bugs slip through with it. Heisenscope reads the test reports from CI and says which tests the evidence shows to be flaky. Everything here is synthetic data, scored by the real model." |
| 0:20 | Point at the counts: flaky, broken, stable, unknown | "Each test is flaky, broken, stable, or unknown. Unknown is a real answer: there is not enough evidence yet." |
| 0:35 | Click **reconnects after a dropped connection** | "This one passed and failed on the same commit. The score is the model's probability that the test is intermittent. It is not the failure rate, which is shown separately with its interval." |
| 0:55 | **Current environments** table | "Each environment is scored on its own. Here the test never failed in one and failed 14 of 42 times in the other. Adding those up would hide that." |
| 1:10 | **Run by run** | "These are the stored executions, commit by commit. A flip counts only within one commit, because between commits the code changed." |
| 1:25 | **Why it might be flaky** | "The failure message is shown as evidence. Below it is an experimental fallback that matches keywords. It is often unable to say, and it can be wrong. A language model can be connected, but I have not measured one, so the demo shows none." |
| 1:45 | **Quarantine** history | "A person decides to quarantine, and gives a reason. The history records who, why and on what numbers. The test keeps running and its failures are still recorded." |
| 2:00 | Back to the list, click **uses the shipping address** | "This test fails too, but it now fails repeatedly. It is broken, not flaky, so it cannot be quarantined." |
| 2:15 | [Recall chart](../../eval/charts/recall-clean.svg), then the noise table in the README | "I compared the model with two simple rules. On clean data the simple rules find more. With 1% of passes turned into noise failures, after 10 runs the model's precision was 99% against 85%, and it found 91% against 98%. These are synthetic tests, and the service is not deployed yet." |

Before recording, read the numbers in row 0:55 off the screen: they belong to the current recording of the demo.
