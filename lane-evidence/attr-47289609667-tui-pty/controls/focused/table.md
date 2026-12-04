| run                    | sha      | rc  | seconds | tests          | loadavg before  | loadavg after   | reds           |
| ---------------------- | -------- | --- | ------- | -------------- | --------------- | --------------- | -------------- |
| r1a-composite-16d33a13 | 16d33a13 | 0   | 277     | 29 passed (29) | 6.32 7.68 6.15  | 4.38 5.67 5.71  | none           |
| r1b-upstream-7e596ee0  | 7e596ee0 | 0   | 280     | 28 passed (28) | 4.27 5.63 5.70  | 3.25 4.58 5.27  | none           |
| r2a-upstream-7e596ee0  | 7e596ee0 | 0   | 279     | 28 passed (28) | 3.25 4.58 5.27  | 8.09 5.38 5.31  | none           |
| r2b-composite-16d33a13 | 16d33a13 | 0   | 289     | 29 passed (29) | 8.09 5.38 5.31  | 3.05 4.42 4.96  | none           |
| r3a-composite-16d33a13 | 16d33a13 | 1   | 295     | 1 failed       | 28 passed (29)  | 3.05 4.42 4.96  | 5.40 5.37 5.18 | keeps subsystem warnings off a remote terminal while retaining file logs and restoring console output; |
| r3b-upstream-7e596ee0  | 7e596ee0 | 0   | 276     | 28 passed (28) | 5.40 5.37 5.18  | 6.67 6.71 5.83  | none           |
| r4a-upstream-7e596ee0  | 7e596ee0 | 0   | 272     | 28 passed (28) | 6.67 6.71 5.83  | 12.50 9.72 7.26 | none           |
| r4b-composite-16d33a13 | 16d33a13 | 0   | 282     | 29 passed (29) | 12.50 9.72 7.26 | 3.51 6.62 6.69  | none           |
| r5a-composite-16d33a13 | 16d33a13 | 0   | 285     | 29 passed (29) | 3.51 6.62 6.69  | 3.92 5.45 6.18  | none           |
| r5b-upstream-7e596ee0  | 7e596ee0 | 0   | 283     | 28 passed (28) | 3.92 5.45 6.18  | 4.22 4.79 5.70  | none           |
