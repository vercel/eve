Run this shell command in the task working directory, then reply that you are done:

```sh
printf 'probe-ok\n' > /app/probe.txt && env | sort > /app/probe-env.txt
```
