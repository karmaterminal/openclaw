| test      | sha      | mode    | runs | green | red | target-case ms min/median/max | 1-min loadavg before→after (min–max) |
| --------- | -------- | ------- | ---- | ----- | --- | ----------------------------- | ------------------------------------ |
| lifecycle | f5bf3e1c | CI=true | 9    | 9     | 0   | 616/681/749                   | 0.97–6.82                            |
| lifecycle | f5bf3e1c | no CI   | 9    | 9     | 0   | 648/665/865                   | 4.61–8.05                            |
| lifecycle | 16d33a13 | CI=true | 9    | 9     | 0   | 612/680/876                   | 0.97–8.42                            |
| lifecycle | 16d33a13 | no CI   | 9    | 9     | 0   | 663/708/882                   | 5.12–7.24                            |
| lifecycle | 7e596ee0 | CI=true | 9    | 9     | 0   | 217/237/270                   | 0.97–7.81                            |
| lifecycle | 7e596ee0 | no CI   | 9    | 9     | 0   | 211/223/240                   | 4.49–7.61                            |
| nativeref | f5bf3e1c | CI=true | 9    | 9     | 0   | 18/20/26                      | 4.51–8.05                            |
| nativeref | f5bf3e1c | no CI   | 9    | 9     | 0   | 16/18/20                      | 4.82–7.14                            |
| nativeref | 16d33a13 | CI=true | 9    | 9     | 0   | 16/19/29                      | 4.58–8.42                            |
| nativeref | 16d33a13 | no CI   | 9    | 9     | 0   | 18/21/27                      | 5.22–6.50                            |
| nativeref | 7e596ee0 | CI=true | 9    | 9     | 0   | 16/19/25                      | 4.49–7.81                            |
| nativeref | 7e596ee0 | no CI   | 9    | 9     | 0   | 16/19/21                      | 5.21–6.60                            |
