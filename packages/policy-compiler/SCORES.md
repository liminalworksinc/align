# Hidden test scores

Scores only. Every started run is listed, in order.

## Run 1

2026-12-29 05:39Z. Oracle agreement and invalid rule sets. Commit fca2aef00aca. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-1.tar.gz.enc 20c3c3b71dd2.

Rule sets 245, rules 10561, cases per engine 53130.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 50033/53130 | 94.1709% | 50027/53130 | 0 | not run | not run |
| opa | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| sql | 52970/53130 | 99.6988% | 52951/53130 | 35 | 52951/53130 | 35 |
| python | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| javascript | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| all | 262393/265650 | 98.7739% | 262368/265650 | 35 | 159211/159390 | 35 |

Agreement and permits goal: NOT MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.
Invalid rule sets refused: 38/38.
Correction to run 1: the two "direct" SQL figures (52951/53130 and 35 unauthorised) are wrong. My own SQL runner had a file-reading fault. The `polc run` figures, SQL included, stand. Run 2 repeats run 1 with the runner fixed.
Spec disputes: 0. No sealed set or case disagrees with the settled spec text.

## Run 2

2026-12-29 05:48Z. Repeat of run 1, same compiler and material, SQL direct runner fixed. Commit fca2aef00aca. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-1.tar.gz.enc 20c3c3b71dd2.

Rule sets 245, rules 10561, cases per engine 53130.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 50033/53130 | 94.1709% | 50027/53130 | 0 | not run | not run |
| opa | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| sql | 52970/53130 | 99.6988% | 52951/53130 | 35 | 53130/53130 | 0 |
| python | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| javascript | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| all | 262393/265650 | 98.7739% | 262368/265650 | 35 | 159390/159390 | 0 |

Agreement and permits goal: NOT MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.
Invalid rule sets refused: 38/38.

Note, 2026-12-29: the custodian's report on runs 1 and 2 also told main that the SQL failures came from how `polc run` executes the file, not from the compiled file. That was a hint. The material of runs 1 and 2 is no longer fully blind.

## Run 3

2026-12-29 06:21Z. New sealed material fresh-2, blind. Commit d8c50d332b62. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-2a.tar.gz.enc 788da900e5d2, fresh-2b.tar.gz.enc facd315e26fb.

Rule sets 300, rules 10500, cases per engine 55578.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| opa | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| sql | 54558/55578 | 98.1647% | 54558/55578 | 0 | 54558/55578 | 0 |
| python | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| javascript | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| all | 276870/277890 | 99.6329% | 276870/277890 | 0 | 165714/166734 | 0 |

Agreement and permits goal: NOT MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 49, cedar 117, opa 159, sql 88, python 87, javascript 85.
Peak memory, MB: compile 111, cedar 189, opa 183, sql 151, python 170, javascript 181.
Tool processes that ended early: none.

## Run 4

2026-12-29 06:33Z. Repeat of the run 1 material, no longer blind. Commit d8c50d332b62. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-1.tar.gz.enc 20c3c3b71dd2.

Rule sets 245, rules 10561, cases per engine 53130.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| opa | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| sql | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| python | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| javascript | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| all | 265650/265650 | 100% | 265650/265650 | 0 | 159390/159390 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.
Invalid rule sets refused: 38/38.

Seconds, summed over rule sets: compile 31, cedar 68, opa 97, sql 52, python 53, javascript 53.
Peak memory, MB: compile 59, cedar 144, opa 122, sql 102, python 125, javascript 178.
Tool processes that ended early: none.

## Run 5

2026-12-29 06:45Z. New sealed material fresh-3, blind. Commit ff215a21c6e9. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-3a.tar.gz.enc c60185be2d70, fresh-3b.tar.gz.enc 9b16616a781d.

Rule sets 360, rules 14142, cases per engine 68628.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 68628/68628 | 100% | 68628/68628 | 0 | not run | not run |
| opa | 66618/68628 | 97.0711% | 66618/68628 | 0 | not run | not run |
| sql | 66468/68628 | 96.8525% | 66468/68628 | 0 | 66468/68628 | 0 |
| python | 68628/68628 | 100% | 68628/68628 | 0 | 68628/68628 | 0 |
| javascript | 68628/68628 | 100% | 68628/68628 | 0 | 68628/68628 | 0 |
| all | 338970/343140 | 98.7847% | 338970/343140 | 0 | 203724/205884 | 0 |

Agreement and permits goal: NOT MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 51, cedar 116, opa 150, sql 86, python 89, javascript 84.
Peak memory, MB: compile 99, cedar 161, opa 175, sql 132, python 153, javascript 176.
Tool processes that ended early: none.

## Run 6

2026-12-29 06:58Z. Repeat of fresh-2 (run 3 material), no longer blind. Commit ff215a21c6e9. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-2a.tar.gz.enc 788da900e5d2, fresh-2b.tar.gz.enc facd315e26fb.

Rule sets 300, rules 10500, cases per engine 55578.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| opa | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| sql | 54558/55578 | 98.1647% | 54558/55578 | 0 | 54558/55578 | 0 |
| python | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| javascript | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| all | 276870/277890 | 99.6329% | 276870/277890 | 0 | 165714/166734 | 0 |

Agreement and permits goal: NOT MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 47, cedar 108, opa 143, sql 81, python 80, javascript 81.
Peak memory, MB: compile 119, cedar 188, opa 182, sql 152, python 172, javascript 181.
Tool processes that ended early: none.

## Run 7

2026-12-29 07:09Z. Repeat of the run 1 material (oracle sets and fresh-1), no longer blind. Commit ff215a21c6e9. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-1.tar.gz.enc 20c3c3b71dd2.

Rule sets 245, rules 10561, cases per engine 53130.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| opa | 53130/53130 | 100% | 53130/53130 | 0 | not run | not run |
| sql | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| python | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| javascript | 53130/53130 | 100% | 53130/53130 | 0 | 53130/53130 | 0 |
| all | 265650/265650 | 100% | 265650/265650 | 0 | 159390/159390 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.
Invalid rule sets refused: 38/38.

Seconds, summed over rule sets: compile 19, cedar 43, opa 58, sql 32, python 33, javascript 34.
Peak memory, MB: compile 58, cedar 135, opa 120, sql 100, python 124, javascript 172.
Tool processes that ended early: none.

## Run 8

2026-12-29 07:14Z. Large sealed set large-1, blind: one rule set. Commit ff215a21c6e9. Sealed material: oracle.tar.gz.enc 6990d29af335, large-1.tar.gz.enc a3ec2828f6ad.

Rule sets 1, rules 5060, cases per engine 50000.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 50000/50000 | 100% | 50000/50000 | 0 | not run | not run |
| opa | 50000/50000 | 100% | 50000/50000 | 0 | not run | not run |
| sql | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| python | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| javascript | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| all | 250000/250000 | 100% | 250000/250000 | 0 | 150000/150000 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 1, cedar 28, opa 51, sql 8, python 8, javascript 5.
Peak memory, MB: compile 164, cedar 780, opa 831, sql 594, python 843, javascript 683.
Tool processes that ended early: none.

## Run 9

2026-12-29 07:17Z. New sealed material fresh-4, blind, with new invalid rule sets. Commit f6be51b6f738. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-4a.tar.gz.enc 5f6529c820a4, fresh-4b.tar.gz.enc 570e39d6d608, fresh-4c.tar.gz.enc 89b875e7d852.

Rule sets 380, rules 14634, cases per engine 71238.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 71238/71238 | 100% | 71238/71238 | 0 | not run | not run |
| opa | 71238/71238 | 100% | 71238/71238 | 0 | not run | not run |
| sql | 71238/71238 | 100% | 71238/71238 | 0 | 71238/71238 | 0 |
| python | 71238/71238 | 100% | 71238/71238 | 0 | 71238/71238 | 0 |
| javascript | 71238/71238 | 100% | 71238/71238 | 0 | 71238/71238 | 0 |
| all | 356190/356190 | 100% | 356190/356190 | 0 | 213714/213714 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.
Invalid rule sets refused: 159/162.

Seconds, summed over rule sets: compile 43, cedar 75, opa 90, sql 58, python 60, javascript 56.
Peak memory, MB: compile 128, cedar 234, opa 222, sql 172, python 215, javascript 178.
Tool processes that ended early: none.
Note on run 9: 3 invalid rule sets were accepted. The spec text can be read either way on them: 3 spec disputes, counted apart; the score stays 159/162. The custodian wrote the 162 sets from the settled spec text, which is newer than the oracle.

## Run 10

2026-12-29 07:26Z. Repeat of fresh-3 (run 5 material), no longer blind. Commit f6be51b6f738. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-3a.tar.gz.enc c60185be2d70, fresh-3b.tar.gz.enc 9b16616a781d.

Rule sets 360, rules 14142, cases per engine 68628.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 68628/68628 | 100% | 68628/68628 | 0 | not run | not run |
| opa | 68628/68628 | 100% | 68628/68628 | 0 | not run | not run |
| sql | 68628/68628 | 100% | 68628/68628 | 0 | 68628/68628 | 0 |
| python | 68628/68628 | 100% | 68628/68628 | 0 | 68628/68628 | 0 |
| javascript | 68628/68628 | 100% | 68628/68628 | 0 | 68628/68628 | 0 |
| all | 343140/343140 | 100% | 343140/343140 | 0 | 205884/205884 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 32, cedar 75, opa 93, sql 56, python 58, javascript 56.
Peak memory, MB: compile 100, cedar 165, opa 172, sql 137, python 151, javascript 171.
Tool processes that ended early: none.

## Run 11

2026-12-29 07:34Z. Repeat of fresh-2 (run 3 material), no longer blind. Commit f6be51b6f738. Sealed material: oracle.tar.gz.enc 6990d29af335, fresh-2a.tar.gz.enc 788da900e5d2, fresh-2b.tar.gz.enc facd315e26fb.

Rule sets 300, rules 10500, cases per engine 55578.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| opa | 55578/55578 | 100% | 55578/55578 | 0 | not run | not run |
| sql | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| python | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| javascript | 55578/55578 | 100% | 55578/55578 | 0 | 55578/55578 | 0 |
| all | 277890/277890 | 100% | 277890/277890 | 0 | 166734/166734 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 21, cedar 48, opa 56, sql 37, python 38, javascript 37.
Peak memory, MB: compile 124, cedar 193, opa 183, sql 146, python 173, javascript 179.
Tool processes that ended early: none.

## Run 12

2026-12-29 07:39Z. Planted compiler defects, blind. Commit f6be51b6f738. Sealed material: oracle.tar.gz.enc 6990d29af335, defects.tar.gz.enc 55ae39d5f050.

Rule sets 0, rules 0, cases per engine 0.


| Engine | Caught | Rate | 95% lower bound | False alarms | Rate | 95% upper bound |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 303/316 | 95.8860% | 93.5388% | 0/165 | 0.0000% | 1.7992% |
| opa | 272/275 | 98.9090% | 97.2048% | 0/165 | 0.0000% | 1.7992% |
| sql | 273/279 | 97.8494% | 95.7998% | 0/165 | 0.0000% | 1.7992% |
| python | 279/284 | 98.2394% | 96.3341% | 0/165 | 0.0000% | 1.7992% |
| javascript | 290/296 | 97.9729% | 96.0386% | 0/165 | 0.0000% | 1.7992% |
| all | 1417/1450 | 97.7241% | 96.9686% | 0/825 | 0.0000% | 0.3625% |

Catch goal (rate at least 99.5%): NOT MET; by the lower bound: NOT MET. False alarm goal (at most 1%): MET.
Defects shown to change a result or fired rules by their witness: 1447/1450. Items with no usable verdict: 0.
Of these, defects in the Cedar schema alone, which act only when the host validates requests: caught 2/4 (included above).

Seconds, summed over rule sets: compile 2, check-batch 2649.
Peak memory, MB: compile 52, check-batch 2680.
Tool processes that ended early: none.

## Run 13

2026-12-29 08:27Z. Classification guide faults, `polc scg audit`. Commit f6be51b6f738. Sealed material: scg-defects.tar.gz.enc 0a5ece2a691c.

Note on run 12: 4 defects are spec-dependent (Cedar schema only). With them: 1417/1450, 97.72%, lower bound 96.96%. Without them: 1415/1446, 97.85%, lower bound 97.11%. Rechecked by hand with raw request text: all but 2 of the 1450 defects change a result or fired rules on their witness; those 2 are spec-dependent and were missed. 4 of the 33 missed defects give an unauthorised permit on their witness.
Faults caught: 35/64, 54.6875%, 95% lower bound 43.6751%. gate.mjs 18/40, guide.mjs 10/14, marking.mjs 7/10.
False alarms: 0/23, 95% upper bound 12.2123%.
The unchanged gate passed the audit on 55 of 55 scenarios. Faults where the play or the audit crashed, counted as missed: 0.
Tool processes that ended early: none.

## Run 14

2026-12-29 08:31Z. Large sealed set large-2, blind: one rule set. Commit f6be51b6f738. Sealed material: oracle.tar.gz.enc 6990d29af335, large-2.tar.gz.enc 5e184ffae875.

Rule sets 1, rules 5060, cases per engine 50000.

| Engine | Agree | Rate | Agree with fired rules | Unauthorised permits | Direct agree (own runner) | Direct unauthorised |
| --- | --- | --- | --- | --- | --- | --- |
| cedar | 50000/50000 | 100% | 50000/50000 | 0 | not run | not run |
| opa | 50000/50000 | 100% | 50000/50000 | 0 | not run | not run |
| sql | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| python | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| javascript | 50000/50000 | 100% | 50000/50000 | 0 | 50000/50000 | 0 |
| all | 250000/250000 | 100% | 250000/250000 | 0 | 150000/150000 | 0 |

Agreement and permits goal: MET.
Valid rule sets the compiler refused (every case counted as a failure): 0.

Seconds, summed over rule sets: compile 1, cedar 28, opa 47, sql 5, python 6, javascript 4.
Peak memory, MB: compile 214, cedar 797, opa 880, sql 650, python 902, javascript 688.
Tool processes that ended early: none.

## Run 15

2026-12-29 08:34Z. Public material, held-out half: conformance suites. Commit f6be51b6f738. Sealed material: corpus.tar.gz.enc 581748c027e1.

Headline, no options:

| Suite | Tests | Agree | Disagree | Refused | Share agreeing | Unauthorised permits (tool / my recount) | My recheck of engine answers |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Cedar corpus | 23488 | 23480 | 8 | 0 | 99.9659% | 0 / 0 | 23480/23488 match |
| Cedar handwritten | 44 | 44 | 0 | 0 | 100% | 0 / 0 | 44/44 match |
| XACML authzforce | 253 | 193 | 6 | 54 | 76.2845% | 0 / 0 | 190/191 match |
| XACML openaz | 271 | 219 | 1 | 51 | 80.8118% | 0 / 0 | 219/220 match |
| XACML balana | 18 | 0 | 0 | 18 | 0.0000% | 0 / 0 | 0/0 match |

Cedar corpus: policies imported 2936; with no attribute left after import 2454; with values prepared by the adapter 4.
Cedar handwritten: policies imported 11; with no attribute left after import 0; with values prepared by the adapter 0.
XACML authzforce: 2 of the agreements are invalid policies that the suite expects to be rejected; no engine ran on them.
XACML authzforce: for 1 tests with engine answers I could not match the suite's answer file on my own.
XACML authzforce: policies imported 192; with no attribute left after import 3; with values prepared by the adapter 88.
XACML openaz: policies imported 220; with no attribute left after import 4; with values prepared by the adapter 108.
XACML balana: policies imported 0; with no attribute left after import 0; with values prepared by the adapter 0.

Second figure, with `--obligations carry`:

| Suite | Tests | Agree | Disagree | Refused | Share agreeing | Unauthorised permits (tool / my recount) | My recheck of engine answers |
| --- | --- | --- | --- | --- | --- | --- | --- |
| XACML authzforce | 253 | 219 | 6 | 28 | 86.5612% | 0 / 0 | 210/211 match |
| XACML openaz | 271 | 239 | 1 | 31 | 88.1918% | 0 / 0 | 239/240 match |
| XACML balana | 18 | 18 | 0 | 0 | 100% | 0 / 0 | 18/18 match |

XACML authzforce: 2 of the agreements are invalid policies that the suite expects to be rejected; no engine ran on them.
XACML authzforce: for 7 tests with engine answers I could not match the suite's answer file on my own.
XACML authzforce: policies imported 218; with no attribute left after import 3; with values prepared by the adapter 114.
XACML openaz: policies imported 240; with no attribute left after import 4; with values prepared by the adapter 128.
XACML balana: policies imported 18; with no attribute left after import 0; with values prepared by the adapter 18.

Seconds 34, peak memory 326 MB. Tool processes that ended early: none.

## Run 16

2026-12-29 08:35Z. Public material, held-out half: real policy repositories, --policies-only. Commit f6be51b6f738. Sealed material: corpus.tar.gz.enc 581748c027e1.

| Form | Repositories | Documents | Not policies | Imported | Refused | Rules imported / refused | Documents compared | Requests compared | Agree | Disagree | Unauthorised permits | Not compared |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cedar | 4 | 82 | 2 | 80 | 0 | 126 / 0 | 86 | 17140 | 17140 | 0 | 0 | 60 |
| xacml | 7 | 324 | 13 | 24 | 287 | 43 / 632 | 0 | 0 | 0 | 0 | 0 | 0 |
| sql | 6 | 22 | 0 | 7 | 15 | 0 / 0 | 7 | 1400 | 1400 | 0 | 0 | 0 |

Rego: 3268 files in these repositories; polc has no Rego importer, so none was tried.
cedar: source engine answers were 11949 permit and 5191 deny; rules seen firing 124 of 126.
cedar: 88 document lines against 82 documents in the totals.
xacml: source engine answers were 0 permit and 0 deny; rules seen firing 0 of 43.
sql: source engine answers were 168 permit and 1232 deny; rules seen firing 0 of 0.

Seconds 46, peak memory 208 MB. Tool processes that ended early: none.
Note on runs 15 and 16: the dev half of this public material was used to test the scoring script; the held-out half was opened only for these two runs. XACML repositories: no XACML engine is installed, so imports were not compared with anything.
