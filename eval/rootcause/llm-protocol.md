# Language-model root causes: protocol

**Status: not run.** There is no local model or API key on the development computer, and no text has been cleared for transfer. No accuracy, latency or cost of a model is known.

Commit this file before the first call. It extends [protocol.md](protocol.md), which stays as it is.

## What is measured

The product's own path: [the prompt](../../apps/api/src/diagnosis/prompt.ts) (version 1, SHA-256 of its instructions `5fc84e36748fe940c4ba33248c5e5a5a59cd5cf183875c9c267b0885ea75f96a`), [the request](../../apps/api/src/diagnosis/providers.ts) (temperature 0, at most 800 tokens, JSON) and the answer check. As in the product, an unusable answer is asked for once more and then counts as `unknown`, text that reads like instructions is not sent, and the time limit is 15 s. A local model may be given a longer limit, which the result records.

The model is compared on the same items with the fixed rules and with the answer that always names the most frequent cause. Cohorts, labels and measures are those of [protocol.md](protocol.md): accuracy, coverage, accuracy when answering, macro-F1, precision and recall per cause, abstention, the confusion matrix and 95% intervals (bootstrap seed `HS-303/llm/v1`). Added: latency at the 50th and 95th percentile, token counts where the service reports them, and cost.

## How independent this is

Neither cohort is untouched.

- Both were used to measure the rules, and their results are known.
- The prompt was written after the messages of cohort B had been read. Its sentence "A plain assertion failure usually shows none" reflects them.
- The model's makers may have trained on the public commit messages of cohort A.

So the result describes this model on these two cohorts. It is not a blind test and says little about failures in other projects. A blind test needs failure messages from real projects, labelled by hand by someone who has not seen any answer. No such set exists yet.

The prompt and the rules are not changed in response to the results. If either changes, later numbers on these cohorts are exploratory.

## What leaves the computer

Only the instructions and one message per distinct question: 479 messages, about 161 KiB. They are made from public commit messages (cohort A) and from the failures of the project owner's synthetic test zoo (cohort B), redacted as in production. No labels, repository names, links or private logs.

A local model receives it over a loopback address only. For a service, the program stops unless a clearance names the SHA-256 of exactly that text and that service:

```json
{ "payloadSha256": "<printed by prepare>", "destination": "groq", "clearedBy": "<name>", "clearedOn": "YYYY-MM-DD", "accountIsFree": true }
```

Whoever signs it has read the text and checked that the account is free and what the service's terms say about keeping and training on inputs. Cohort A's text is licensed CC BY or CC BY-SA 4.0 (the dataset's archive and its Zenodo record disagree), so it is sent for classification and not published here.

## Run

```sh
npm run build -w @heisenscope/shared
python -I eval/rootcause/fetch.py <replicationPackage.zip from Zenodo 7111773>
node eval/src/llm.ts prepare        # writes eval/.work/llm/payload.ndjson and prints its SHA-256

# a model on this computer, with an OpenAI-compatible server
node eval/src/llm.ts run --provider local --url http://127.0.0.1:11434/v1/chat/completions --model <name> --timeout-ms 120000

# or a free service, after writing the clearance
GROQ_API_KEY=... node eval/src/llm.ts run --provider groq --model <name> --clearance <file> --delay-ms 2000
```

Answers are stored under `eval/.work/llm/` as they arrive, so a run stopped by a quota continues where it left off. Results go to `eval/results/rootcause-llm.json` once every question is answered. A partial run writes no result.
