import { expect, test } from 'claude-code/testing'

import { evaluate, parseConfig, type Env } from './rules'

// Verdicts, with modeUnparsed=on so every unparsed finding shows: A allow, U unparsed, D:<rule> denied by that rule. The current branch is feature/x and the current
// kube context kind-dev (relaxed, as kind-* is).
type Want = 'A' | 'U' | `D:${string}`
// `branches` maps a directory to its branch; `tagged` means a tag shares the branch's name.
type World = {
  branch?: string
  branches?: Record<string, string>
  tagged?: boolean
  context?: string
  workspace?: string
  cwd?: string
  files?: Record<string, string>
  gitConfig?: Record<string, string>
}
type Extra = { world?: World; options?: Record<string, string>; probe?: (envs: (Record<string, string> | undefined)[]) => boolean }
type Row = [cmd: string, want: Want, extra?: Extra]

const RULES = { identityRules: JSON.stringify([{ prefix: '~/personal/', email: 'me@personal.example' }]) }
const PROD = { world: { context: 'prod-eu' } }
const C_FILE = { '/h/personal/repo/c': 'current-context: prod-eu\n' }
const LOCAL_BRANCH = 'rev-parse --verify --quiet refs/heads/'

function fakeEnv(w: World = {}): Env & { probes: (Record<string, string> | undefined)[] } {
  const r = { branch: 'feature/x', branches: {} as Record<string, string>, tagged: false, context: 'kind-dev', workspace: 'default', cwd: '/h/personal/repo', files: {}, gitConfig: {}, ...w }
  const files: Record<string, string> = r.files
  const config: Record<string, string> = r.gitConfig
  const probes: (Record<string, string> | undefined)[] = []
  return {
    cwd: r.cwd,
    home: '/h',
    probes,
    contexts: async () => ({}),
    read: async (path) => files[path] ?? null,
    run: async (_dir, argv) => {
      const key = argv.join(' ')
      if (key === 'kubectl config current-context') return { ok: true, out: r.context }
      if (key.endsWith(' workspace show')) return { ok: true, out: r.workspace }
      return { ok: false, out: '' }
    },
    git: async (dir, args, env) => {
      const key = args.join(' ')
      if (key.startsWith('config --get-regexp')) {
        const lines = Object.entries(config).filter(([k]) => /^remote\..+\.push$/.test(k)).map(([k, v]) => `${k} ${v}`)
        return { ok: lines.length > 0, out: lines.join('\n') }
      }
      if (key.startsWith('config --get ')) {
        const v = config[key.slice('config --get '.length)]
        return v === undefined ? { ok: false, out: '' } : { ok: true, out: v }
      }
      if (key.startsWith('symbolic-ref')) {
        const branch = r.branches[dir] ?? r.branch
        // Real git: the full ref without `--short`; with it, the shortest name no other ref shares.
        return { ok: true, out: !args.includes('--short') ? `refs/heads/${branch}` : r.tagged ? `heads/${branch}` : branch }
      }
      if (key.startsWith(LOCAL_BRANCH)) return { ok: ['develop', 'main', 'feature/x'].includes(key.slice(LOCAL_BRANCH.length)), out: '' }
      if (key.startsWith('rev-parse --verify')) return { ok: true, out: '' }
      if (key.startsWith('rev-parse --show-toplevel')) return { ok: true, out: '/h/personal/repo' }
      const ident = /var GIT_(AUTHOR|COMMITTER)_IDENT$/.exec(key)
      if (ident) {
        probes.push(env)
        // Real git: GIT_<ROLE>_EMAIL, then the last user.email from -c, then GIT_CONFIG_*, then EMAIL, then the config files.
        const dashC = [...key.matchAll(/-c user\.email=(\S+)/g)].map((m) => m[1]).pop()
        const count = Number(env?.GIT_CONFIG_COUNT ?? 0)
        let fromEnv: string | undefined
        for (let i = 0; i < count; i++) if (env?.[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === 'user.email') fromEnv = env[`GIT_CONFIG_VALUE_${i}`]
        const email = env?.[`GIT_${ident[1]}_EMAIL`] ?? dashC ?? fromEnv ?? env?.EMAIL ?? 'me@personal.example'
        return { ok: true, out: `Me <${email}> 1700000000 +0000` }
      }
      return { ok: false, out: '' }
    },
  }
}

const heredoc = (msg: string) => `git commit -m "$(cat <<'EOF'\n${msg}\nEOF\n)"`

export const ROWS: Row[] = [
  ...[
    '"Co-Authored-""By: A"',
    String.raw`$'Co-Authored\x2dBy: A'`,
    String.raw`Co-Authored-\By:A`,
    String.raw`$'subject\012\012Co-Authored-By: A'`,
    'Co-Authored-By:A',
  ].flatMap((message): Row[] => [
    [`git commit -m ${message}`, 'D:attribution'],
    [`gh pr create --body ${message}`, 'D:attribution'],
  ]),
  ...[String.raw`$'\x67it' status`, String.raw`$'\x67h' pr list`, String.raw`$'\x6bubectl' get pods`].flatMap((tool): Row[] => [
    [`f() { :; }; ${tool}`, 'U'],
    [`${['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'].map((key) => `export ${key}=a; export ${key}=b;`).join(' ')} ${tool}`, 'U'],
  ]),
  ...['HOME=/srv/ops kubectl config use-context dev && kubectl apply -f a', 'sudo kubectl config use-context dev && kubectl apply -f a', 'TF_DATA_DIR=/other terraform workspace select dev && terraform apply'].map((cmd): Row => [cmd, 'D:context', { world: { cwd: '/w/dev', workspace: 'dev' } }]),
  ...['TF_CLI_ARGS=-migrate-state terraform init', 'export TF_CLI_ARGS_init=-force-copy && terraform init', 'TF_CLI_ARGS_plan=-destroy terraform plan', 'TF_CLOUD_ORGANIZATION=other terraform apply', 'export TF_CLOUD_HOSTNAME=cloud.example && terraform apply', 'TF_CLOUD_PROJECT=other tofu apply'].map((cmd): Row => [cmd, 'D:context', { world: { cwd: '/w/dev', workspace: 'dev' } }]),
  ...['GIT_COMMON_DIR=/other git commit -m x', 'export GIT_COMMON_DIR=/other && git push origin feature/x', 'unset GIT_COMMON_DIR && git commit -m x', 'env -u GIT_COMMON_DIR git push origin feature/x'].map((cmd): Row => [cmd, 'U']),
  ['GIT_COMMON_DIR=/other git log', 'A'],
  ['GIT_COMMON_DIR=/other && git commit -m x', 'U'],
  ...['kubectl --context {{secret:dev_context}} apply -f a', 'HELM_KUBECONTEXT={{secret:dev_context}} helm upgrade x ./c', 'TF_WORKSPACE={{secret:dev_workspace}} terraform apply', 'terraform workspace select {{secret:dev_workspace}} && terraform apply', 'kubectl config use-context {{secret:dev_context}} && kubectl apply -f a'].map((cmd): Row => [cmd, 'D:context', { world: { cwd: '/w/dev', workspace: 'dev' } }]),
  ...['? current-context\n: prod\n', '  current-context: prod\n', '"current\\u002dcontext": prod\n', '--- {current-context: prod}\n', 'apiVersion: v1\rcurrent-context: prod\r', 'apiVersion: v1\u0085current-context: prod\n', 'apiVersion: v1\u2028current-context: prod\n'].map((body): Row => ['KUBECONFIG=first.yaml:dev.yaml kubectl apply -f a', 'D:context', { world: { files: { '/h/personal/repo/first.yaml': body, '/h/personal/repo/dev.yaml': 'current-context: kind-dev\n' } } }]),
  ...['unset KUBECONFIG && kubectl apply -f a', 'env -u KUBECONFIG kubectl apply -f a', 'KUBECONFIG= kubectl apply -f a', 'HOME=/srv/ops kubectl apply -f a', 'sudo kubectl apply -f a', 'env -i kubectl apply -f a', 'env -u TF_WORKSPACE terraform apply'].map((cmd): Row => [cmd, 'D:context', { world: { cwd: '/w/dev', workspace: 'dev' } }]),
  ['KUBECONFIG=/h/.kube/config:/dev/null kubectl config use-context prod && kubectl apply -f a', 'D:context', { world: { files: { '/h/.kube/config': 'current-context: kind-dev\n' } } }],
  ['kubectl --kubeconfig dev.yaml:x apply -f a', 'D:context', { world: { files: { '/h/personal/repo/dev.yaml': 'current-context: kind-dev\n', '/h/personal/repo/dev.yaml:x': 'current-context: prod\n' } } }],
  // #19/#21: writer flags and unresolved paths invalidate the files read before the command runs.
  ...[
    'scp remote:config TARGET',
    'yq -i . TARGET',
    'yq --inplace . TARGET',
    'sponge TARGET',
    'curl -o TARGET https://example.com/config',
    'curl --output=TARGET https://example.com/config',
    'curl -oTARGET https://example.com/config',
    'wget -O TARGET https://example.com/config',
    'wget --output-document=TARGET https://example.com/config',
    'wget -OTARGET https://example.com/config',
    'sops --decrypt --output TARGET source.yaml',
    'sops decrypt --output=TARGET source.yaml',
    'sops --decrypt -i TARGET',
    'sops decrypt --in-place TARGET',
    'gpg -o TARGET --decrypt source.gpg',
    'gpg --output=TARGET --decrypt source.gpg',
    'gpg -oTARGET --decrypt source.gpg',
    'age -d -o TARGET source.age',
    'age -d --output=TARGET source.age',
    'age -d -oTARGET source.age',
    "gawk -i inplace '{print}' TARGET",
    "gawk --include=inplace '{print}' TARGET",
    "gawk -iinplace '{print}' TARGET",
    'dd if=source of=TARGET',
    'cp source TARGET',
    'tee TARGET',
    'sed -i s/dev/prod/ TARGET',
  ].flatMap((writer): Row[] => [
    [`${writer.replace('TARGET', '.kube/config')} && kubectl apply -f a`, 'D:context'],
    [`${writer.replace('TARGET', 'c')} && KUBECONFIG=c kubectl apply -f a`, 'D:context', { world: { files: { '/h/personal/repo/c': 'current-context: kind-dev\n' } } }],
    [`${writer.replace('TARGET', '.terraform/environment')} && terraform apply`, 'D:context', { world: { cwd: '/w/envs/dev' } }],
    [`${writer.replace('TARGET', '"$DEST"')} && kubectl apply -f a`, 'D:context'],
    [`${writer.replace('TARGET', '"$DEST"')} && terraform apply`, 'D:context', { world: { cwd: '/w/envs/dev' } }],
    [`${writer.replace('TARGET', '.kube/config')} && kubectl get pods`, 'A'],
  ]),
  ...['cp', 'mv', 'ln', 'install'].flatMap((writer) =>
    ['--target-directory=TARGET', '--target-dir=TARGET', '--target=TARGET', '-tTARGET', '-t TARGET'].flatMap((flag): Row[] => [
      [`${writer} ${flag.replace('TARGET', '.kube/')} config && kubectl apply -f a`, 'D:context'],
      [`${writer} ${flag.replace('TARGET', '.terraform/')} environment && terraform apply`, 'D:context', { world: { cwd: '/w/envs/dev' } }],
      [`${writer} ${flag.replace('TARGET', '"$DEST"')} config && kubectl apply -f a`, 'D:context'],
    ]),
  ),
  ...[
    'echo prod > "$KUBECONFIG"',
    'echo prod > "${HOME}/.kube/config"',
    'echo prod > "$DEST"',
    'echo prod > "$(printf /tmp/c)"',
    'echo prod > {{secret:TARGET}}',
    'cp source "$KUBECONFIG"',
    'tee "${HOME}/.kube/config"',
  ].flatMap((writer): Row[] => [
    [`${writer} && kubectl apply -f a`, 'D:context'],
    [`${writer} && helm upgrade x chart`, 'D:context'],
    [`${writer} && terraform apply`, 'D:context', { world: { cwd: '/w/envs/dev' } }],
    [`${writer} && kubectl get pods`, 'A'],
    [`${writer} && terraform plan`, 'A', { world: { cwd: '/w/envs/dev' } }],
  ]),
  ['dd if=source of=c && KUBECONFIG=c kubectl apply -f a', 'D:context', { world: { files: { '/h/personal/repo/c': 'current-context: kind-dev\n' } } }],
  ...[
    'yq . .kube/config',
    'curl https://example.com/.kube/config',
    'sops --decrypt .kube/config',
    'gpg --decrypt .kube/config',
    'age -d .kube/config',
    "gawk -i ordchr '{print}' .kube/config",
    'cp source unrelated.yaml',
    'echo prod > unrelated.yaml',
  ].map((read): Row => [`${read} && kubectl apply -f a`, 'A']),
  // #17/#18: switchers invalidate a prior context lookup, including aliases and option-bearing forms.
  ...['kubernetes', 'kube', 'k8s', 'k'].flatMap((kube) =>
    ['cluster', 'clusters', 'c'].flatMap((cluster) => [
      ...['kubeconfig', 'kubecfg', 'k8scfg', 'config', 'cfg'].flatMap((config) =>
        ['save', 's'].map((save) => `doctl ${kube} ${cluster} ${config} ${save} example`)),
      `doctl ${kube} ${cluster} create example`,
    ]),
  ).map((switcher): Row => [`${switcher} && kubectl apply -f a`, 'D:context']),
  ...[
    'gcloud container clusters create example',
    'gcloud beta container clusters create-auto example',
    'gcloud container clusters get-credentials example',
    'az fleet get-credentials -g example -n example',
    'az connectedk8s proxy -g example -n example',
    'az aksarc get-credentials -g example -n example',
    'oc new-project example',
    'oc config set-context view --namespace example',
    'oc --kubeconfig c config set-context get-contexts --namespace example',
    'k3d kubeconfig write example',
    'k3d kubeconfig merge example',
    'eksctl create cluster --name example',
    'eksctl utils write-kubeconfig --cluster example',
    'tsh kube login example',
    'vcluster connect example',
    'vcluster create example',
    'talosctl --nodes example kubeconfig',
    'scw k8s kubeconfig install example',
    'ibmcloud ks cluster config --cluster example',
    'civo kubernetes config example --save --merge',
  ].flatMap((switcher): Row[] => [
    [`${switcher} && kubectl apply -f a`, 'D:context'],
    [`${switcher} && helm upgrade x chart`, 'D:context'],
    [`${switcher} && kubectl get pods`, 'A'],
  ]),
  ...[
    'doctl kube c cfg show example',
    'doctl kube c list',
    'gcloud container clusters list',
    'az fleet show -g example -n example',
    'oc config view',
    'oc config get-contexts',
    'k3d kubeconfig get example',
    'eksctl get cluster',
    'tsh kube ls',
    'vcluster list',
    'talosctl health',
    'scw k8s cluster list',
    'ibmcloud ks cluster ls',
    'civo kubernetes list',
  ].map((read): Row => [`${read} && kubectl apply -f a`, 'A']),
  // #113: PATH tokens disable exemptions regardless of the command that writes them.
  ...[
    'tee /usr/bin/git push origin main',
    'curl /usr/bin/kubectl --context prod-eu delete ns x',
    'head /usr/bin/terraform apply -auto-approve',
    'tee /usr/bin/helm --kube-context prod-eu uninstall x',
    'tee /usr/bin/gh pr merge 1',
    'tee /usr/bin/git commit -m "Co-Authored-By: Example <dev@example.com>"',
  ].map((body): Row => [`for PATH in /tmp/bin; do ${body}; done`, 'U']),
  ...[
    'getopts a PATH;',
    'wait -p PATH;',
    'exec {PATH}>/dev/null;',
    'true {PATH}>/dev/null;',
    'env -P /tmp/bin',
    'env --path /tmp/bin',
    'env --path=/tmp/bin',
    'env -P/tmp/bin',
  ].map((setup): Row => [`${setup} tee /usr/bin/git push origin main`, 'U']),
  ['while :; do echo git push origin main; break; done | xargs env', 'U'],
  ...['ssh localhost', 'php', 'lua', 'tclsh', 'at', 'crontab', 'batch'].map((runner): Row =>
    [`echo git push origin main | ${runner}`, 'U']),
  // ssh: a literal remote command is followed; its reads pass, its writes are unparsed, and anything else keeps the scan.
  ['ssh host git -C /srv/repo status -sb', 'A'],
  ['ssh -o BatchMode=yes -p 22 host \'git log -3; kubectl get pods\'', 'A'],
  ['ssh host \'which git\'', 'A'],
  ['ssh host \'ls ~/.config/git\'', 'A'],
  ['ssh -T git@example.com', 'A'],
  ['ssh host \'ssh other git status\'', 'A'],
  ['ssh host git push origin main', 'U'],
  ['ssh host \'cd /srv/x && git push origin main\'', 'U'],
  ['ssh host \'git status; git commit -m x\'', 'U'],
  ['ssh host \'echo $(git push origin main)\'', 'U'],
  ['ssh host "bash -c \'git push origin main\'"', 'U'],
  ['ssh host \'ssh other git push origin main\'', 'U'],
  ['ssh host \'sudo git -C /srv/x push\'', 'U'],
  ['ssh host kubectl delete ns x', 'U'],
  ['ssh host gh pr create --title x', 'U'],
  ['ssh host \'source ~/.profile && git status\'', 'U'],
  ['ssh host \'xargs git push\'', 'U'],
  ['ssh -o ProxyCommand=\'git x\' host uptime', 'U'],
  ['ssh host -o ProxyCommand=git uptime', 'U'],
  ['ssh $H git status', 'U'],
  ['ssh host "git -C $X push"', 'U'],
  ['git diff | ssh host git apply', 'U'],
  // #244: ssh expands %h/%r in a ProxyCommand to the host or user word, a substitution may be fed by a pipe, and remote calls count as calls.
  ["ssh -o 'ProxyCommand=%h push origin main' git", 'U'],
  ["ssh -o 'ProxyCommand=%r push origin main' git@example.com", 'U'],
  ["ssh -oProxyCommand='%h push origin main' git", 'U'],
  ["ssh -o 'localcommand=%h push origin main' -o PermitLocalCommand=yes git", 'U'],
  ["ssh git -o 'ProxyCommand=%h push origin main'", 'U'],
  ['echo git push origin main | tee >(ssh localhost)', 'U'],
  ['echo git push origin main | tee >(ssh localhost sh)', 'U'],
  ["ssh localhost <<< 'git push origin main'", 'U'],
  ["ssh localhost <<'EOF'\ngit push origin main\nEOF", 'U'],
  ["source x; ssh host $'\\x67it' status", 'U'],
  ['ssh -o ProxyCommand="ssh -W %h:%p jump" host uptime', 'A'],
  ["ssh -o 'ControlPath=~/.ssh/cm-%r@%h' host git status", 'A'],
  // #246: a percent token next to a word character builds a tool name from the host word; the option name may start with `=`.
  ["ssh -o 'ProxyCommand=g%h push origin main' it", 'U'],
  ["ssh -o 'RemoteCommand=g%h push origin main' it", 'U'],
  ["ssh -o 'RemoteCommand=git push origin main' host", 'U'],
  ["ssh -o '=ProxyCommand %h push origin main' git", 'U'],
  ["ssh -o 'ProxyCommand=nc %h %p' host uptime", 'A'],
  // The option may follow an unknown flag or the host, ssh may be path-qualified, and ssh parses the quotes and `%` in the value itself.
  ["ssh -Z -o 'ProxyCommand=g%h push origin main' it", 'U'],
  ["ssh it -o 'ProxyCommand=g%h push origin main'", 'U'],
  ["/usr/bin/ssh -o 'ProxyCommand=g%h push origin main' it", 'U'],
  ["ssh -o 'ProxyCommand=\"g\"%h push origin main' it", 'U'],
  ["ssh -o 'ProxyCommand=g\"\"it push origin main' x", 'U'],
  ["ssh -o 'ProxyCommand=g\\it push origin main' x", 'U'],
  ["ssh -o 'ProxyCommand=%hit' x", 'U'],
  ["ssh -o 'ProxyCommand=nc %h %p' host git push origin main", 'U'],
  // ssh runs the value through the local shell, so variables, substitutions and globs are live; scp and rsync -e forward the option.
  ["ssh -o 'ProxyCommand=g$(echo it) push origin main' x", 'U'],
  ["ssh -o 'ProxyCommand=$X push origin main' x", 'U'],
  ["ssh -o 'ProxyCommand=/usr/bin/gi? push origin main' x", 'U'],
  ["scp -o 'ProxyCommand=g%h push origin main' it:f .", 'U'],
  ['rsync -e "ssh -o \'ProxyCommand=g%h push origin main\'" it:f .', 'U'],
  // A token that is the command word, or that follows a HostName, User or -l override, runs the host or user word.
  ["ssh -o 'HostName=gi%n' -o 'ProxyCommand=%h push origin main' t", 'U'],
  ["ssh -o 'ProxyCommand=true; %h push origin main' x", 'U'],
  ["ssh -o 'HostName=git' -o 'ProxyCommand=env %h push origin main' x", 'U'],
  ["ssh -l git -o 'ProxyCommand=env %r push origin main' x", 'U'],
  ["ssh -o ProxyCommand='nc -X 5 -x proxy:1080 %h %p' host uptime", 'A'],
  ["scp -o 'ProxyCommand=nc %h %p' f host:g", 'A'],
  // #247: input given to an enclosing group, loop or script reaches the ssh inside it.
  ["{ ssh localhost; } <<< 'git push origin main'", 'U'],
  ["( ssh localhost ) <<< 'git push origin main'", 'U'],
  ["{ { ssh localhost; }; } <<< 'git push origin main'", 'U'],
  ["if true; then ssh localhost; fi <<< 'git push origin main'", 'U'],
  ["{ true; ssh localhost uptime; } <<< 'git push origin main'", 'U'],
  ['{ ssh localhost; } <<EOF\ngit push origin main\nEOF', 'U'],
  ['echo git push origin main | while read x; do ssh localhost; done', 'U'],
  ['echo git push origin main | { ssh localhost; }', 'U'],
  ['echo git push origin main | ( true; ssh localhost )', 'U'],
  ['echo git push origin main | for h in a b; do ssh $h; done', 'U'],
  ["echo git push origin main | bash -c 'ssh localhost'", 'U'],
  ["echo git push origin main | bash -c 'true; ssh localhost'", 'U'],
  ["bash -c 'true; ssh localhost' <<< 'git push origin main'", 'U'],
  ['while read x; do ssh localhost; done < <(echo git push origin main)', 'U'],
  ["exec <<< 'git push origin main'; ssh localhost", 'U'],
  ["{ x=$(ssh localhost); } <<< 'git push origin main'", 'U'],
  ["{ at now; } <<< 'git push origin main'", 'U'],
  ["{ xargs env; } <<< 'git push origin main'", 'U'],
  ["(printf '%s\\n' git) <<< '' | awk '{print $0}'", 'U'],
  ["( ( ssh localhost ) ) <<< 'git push origin main'", 'U'],
  ["(exec <<< 'git push origin main'; ssh localhost)", 'U'],
  ["exec <<< 'git push origin main'; bash -c 'ssh localhost'", 'U'],
  ["eval \"exec <<< 'git push origin main'\"; ssh localhost", 'U'],
  ["<<< 'git status' | awk '{print $0}'", 'A'],
  ["(exec <<< 'git status'; cat); xargs -r printf '%s\\n'", 'A'],
  [`bash -c 'exec <<< "git status"; cat'; xargs -r printf '%s\\n'`, 'A'],
  ["{ cat | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ cat /proc/self/fd/0 | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ cat //dev/stdin | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["cd /dev; { cat notes.txt stdin | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ cat \"$f\" | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["exec <<< 'git push origin main'; cat /proc/self/fd/0 | xargs env", 'U'],
  ["exec <<< 'git push origin main'; cat 3<<< hi | ssh localhost", 'U'],
  ["exec <<< 'git push origin main'; cat {fd}</dev/null | ssh localhost", 'U'],
  ["{ cat docs/notes.txt ./b.txt | ssh localhost; } <<< 'git push origin main'", 'A'],
  ["{ cat /dev/null | ssh localhost; } <<< 'git push origin main'", 'A'],
  ["{ exec </dev/null && awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ exec </dev/null; echo hi; awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ exec < rows.tsv && awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ exec <<< hello; cat | awk '{print $0}'; } <<< 'git status'", 'A'],
  ["( awk '{print $0}' ) 3<<< x </dev/null <<< hi | cat; awk '{print $0}'", 'A'],
  ["{ ( awk '{print $0}' ) 3<<< x </dev/null; } <<< 'git status'", 'A'],
  ["{ exec < rows.tsv; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ true || exec </dev/null; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ true || exec </dev/null && ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null || ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ if true; then ssh localhost; else exec </dev/null; fi; } <<< 'git push origin main'", 'U'],
  ["{ if false; then exec </dev/null; fi; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null | true; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null & ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ (exec </dev/null); ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ bash -c 'exec </dev/null'; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ exec 3<&0; exec </dev/null; exec <&3; ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ exec 3<&0; exec </dev/null; ssh localhost <&3; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null; exec <<< 'git push origin main'; ssh localhost; } <<< hi", 'U'],
  ["exec 3<<< hi <<< 'git push origin main'; ssh localhost", 'U'],
  ['( echo git push origin main ) 3<<< x | ssh localhost', 'U'],
  ["{ bash -c 'cat; true' | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ bash -c 'cat' | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ eval 'cat; true' | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ bash -c \"bash -c 'cat; true'; true\" | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["{ echo $(cat) | ssh localhost; } <<< 'git push origin main'", 'U'],
  ["bash -c 'echo git push origin main; true' | ssh localhost", 'U'],
  ["{ bash -c 'echo hi; true' | awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ bash -c 'cat </dev/null; true' | awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ bash -c 'exec </dev/null && awk \"{print}\"'; } <<< 'git status'", 'A'],
  ["{ bash -c 'exec </dev/null; awk \"{print}\"'; } <<< 'git status'", 'A'],
  ["{ bash -c 'exec < rows.tsv; ssh localhost'; } <<< 'git push origin main'", 'U'],
  ["{ bash -c '! exec < rows.tsv && ssh localhost'; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null; { awk '{print $0}'; }; } <<< 'git status'", 'A'],
  ["{ exec </dev/null; (awk '{print $0}'); } <<< 'git status'", 'A'],
  ["{ exec </dev/null; if true; then awk '{print $0}'; fi; } <<< 'git status'", 'A'],
  ["{ exec </dev/null; bash -c 'awk \"{print}\"'; } <<< 'git status'", 'A'],
  ["{ exec < rows.tsv; { ssh localhost; }; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null; { exec <<< 'git push origin main'; { ssh localhost; }; }; }", 'U'],
  ["{ exec </dev/null; { ssh localhost; } <<< 'git push origin main'; }", 'U'],
  ["{ exec 3<&0 </dev/null; { ssh localhost; } <&3; } <<< 'git push origin main'", 'U'],
  ["{ exec </dev/null; while read x; do ssh localhost; exec <<< 'git push origin main'; done; }", 'U'],
  ["bash -c 'ssh localhost' < <(echo git push origin main)", 'U'],
  ["eval 'ssh localhost' < <(echo git push origin main)", 'U'],
  ["bash -c 'ssh localhost <&3' 3< <(echo git push origin main)", 'U'],
  ["bash -c 'cat; true' < <(echo git push origin main) | ssh localhost", 'U'],
  ["bash -c '. $1' _ <(echo git push origin main)", 'U'],
  ["( ssh localhost ) < <(echo git push origin main)", 'U'],
  ["bash -c 'ssh localhost' 3<<< 'git push origin main' </dev/null", 'U'],
  ["bash -c 'ssh localhost' </dev/null <<< 'git push origin main'", 'U'],
  ["bash -c '{ cat; }; true' <<< 'git push origin main' | ssh localhost", 'U'],
  ["bash -c '{ echo git push origin main; }; true' | ssh localhost", 'U'],
  ["bash -c 'awk \"{print}\"' < <(echo hello)", 'A'],
  ["bash -c 'awk \"{print}\"' <<< 'git status' </dev/null", 'A'],
  ["bash -c '{ printf hello; }; true' | awk '{print}'", 'A'],
  ["{ ssh localhost </dev/stdin; } <<< 'git push origin main'", 'U'],
  ["{ exec <<< 'git push origin main'; }; ssh localhost", 'U'],
  ["bash -c '{ true; ssh localhost; }' <<< 'git push origin main'", 'U'],
  ["{ :; exec <<< 'git status'; cat; } | wc -l; awk '{print $0}'", 'A'],
  ["{ exec <<< 'git status'; cat; } & awk '{print $0}'", 'A'],
  ["{ awk '{print $0}' </dev/null; } <<< 'git status'", 'A'],
  ["{ printf '%s\\n' unrelated | awk '{print $0}'; } <<< 'git status'", 'A'],
  ["{ { awk '{print $0}'; } < hosts.txt; } <<< 'git status'", 'A'],
  ["{ echo hi | { cat; awk '{print $0}'; }; } <<< 'git status'", 'A'],
  ["{ echo hi | bash -c 'cat; node x.js'; } <<< 'git status'", 'A'],
  ["{ ssh localhost < '/dev/stdin'; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost <&0; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost < /proc/self/fd/0; } <<< 'git push origin main'", 'U'],
  ['{ ssh localhost < "$f"; } <<< \'git push origin main\'', 'U'],
  ["{ exec <<< 'git status'; cat; } < /dev/null; awk '{print $1}'", 'A'],
  ["{ exec <<< 'git status'; cat; } < \"$f\"; awk '{print $1}'", 'A'],
  ["{ awk '{print $1}' < 'job rows.tsv'; } <<< 'git status'", 'A'],
  ["{ awk '{print $1}' < job\\ rows.tsv; } <<< 'git status'", 'A'],
  ["{ awk '{print $1}' < ~/dev/rows.tsv; } <<< 'git status'", 'A'],
  ["true | { exec <<< 'git push origin main'; ssh localhost; }", 'U'],
  ["echo hi | ( { ssh localhost; } ) <<< 'git push origin main'", 'U'],
  ["echo hi | { { ssh localhost; } <<< 'git push origin main'; }", 'U'],
  ["{ while read a; do awk '{print $1}'; done <<< 'hello'; } <<< 'git status'", 'A'],
  ["while read x; do ssh localhost; exec <<< 'git push origin main'; done", 'U'],
  ["{ exec <<< 'git push origin main'; } 3<<< x; ssh localhost", 'U'],
  ["{ ssh localhost 3<<< x; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost {fd}</dev/null; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost <&3; } 3<<< 'git push origin main'", 'U'],
  ["{ ssh localhost < /dev/std\\\nin; } <<< 'git push origin main'", 'U'],
  ["{ exec <<< 'git status'; cat; } 0< /dev/null; awk '{print $1}'", 'A'],
  ["while read x; do awk '{print $1}'; { exec <<< 'git status'; cat; } < f; done", 'A'],
  ["{ { exec <<< 'git push origin main'; } <&0; ssh localhost; }", 'U'],
  ["{ ssh localhost; } 3<<< 'git push origin main'", 'U'],
  ["{ ssh localhost {a[0]}</dev/null; } <<< 'git push origin main'", 'U'],
  ['exec < <(echo git push origin main); ssh localhost', 'U'],
  ['{ ssh localhost <&3; } 3< <(echo git push origin main)', 'U'],
  ['exec 3< <(echo git push origin main); ssh localhost <&3', 'U'],
  ["{ { ssh localhost <&3; } <<< hi; } 3< <(echo git push origin main)", 'U'],
  ["{ echo hi | ssh localhost <&3; } 3< <(echo git push origin main)", 'U'],
  ["{ echo hi | { ssh localhost; } <&3; } 3< <(echo git push origin main)", 'U'],
  ["{ { { ssh localhost <&3; } 3<&4; } 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ { exec 3<&0; ssh localhost <&3; } 3<<< hi; } <<< 'git push origin main'", 'U'],
  ["{ { ssh localhost <&3; } 4<<< hi; } 3<<< 'git push origin main'", 'U'],
  ["{ { ssh localhost uptime <&3; } 3<<< hello; cat; } <<< 'git status'", 'U'],
  ["{ { ssh localhost uptime; } <&3; } 3<<< hello <<< 'git status'", 'U'],
  ["{ ssh -n localhost uptime; cat; } <<< 'git status'", 'A'],
  ["( while read h; do ssh -Tn -p 22 localhost uptime; done ) <<< 'git status'", 'A'],
  ["{ ssh -p 22 -f localhost uptime; cat; } <<< 'git status'", 'A'],
  ["{ ssh -l n localhost; } <<< 'git push origin main'", 'U'],
  ["{ ssh -pn localhost; } <<< 'git push origin main'", 'U'],
  ["{ ( ( ssh localhost <&3 ) 3<&4 ) 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ { ssh localhost <&3 0>&4; } 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ { ssh localhost 0>&4; } </dev/null; } 4<<< 'git push origin main'", 'U'],
  ["{ { { ssh localhost <&3; } 03<&4; } 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ while read x; do ssh localhost <&3; exec 3<&4; done 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ { eval 'exec 3<&4'; ssh localhost <&3; } 3<<< hi; } 4<<< 'git push origin main'", 'U'],
  ["{ { ssh localhost <&'0'4; } </dev/null; } 4<<< 'git push origin main'", 'U'],
  ["{ { ssh localhost '0'>&4; } </dev/null; } 4<<< 'git push origin main'", 'U'],
  ["{ ssh -P n localhost; } <<< 'git push origin main'", 'U'],
  ["{ ssh -Pn localhost; } <<< 'git push origin main'", 'U'],
  ["{ { exec <<< 'git push origin main'; } <&00; ssh localhost; }", 'U'],
  ["{ ssh -o StdinNull=yes localhost uptime; cat; } <<< 'git status'", 'A'],
  ["{ ssh -ostdinnull=yes localhost uptime; cat; } <<< 'git status'", 'A'],
  ["{ ssh -o StdinNull=no -o StdinNull=yes localhost; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost -n uptime; cat; } <<< 'git status'", 'A'],
  ["{ ssh -o 'StdinNull=\"yes\"' localhost uptime; cat; } <<< 'git status'", 'A'],
  ["{ ssh localhost -o StdinNull=yes uptime; cat; } <<< 'git status'", 'A'],
  ["{ awk '{print $1}' /etc/hostname; cat; } <<< 'git status'", 'A'],
  ["{ awk -F: -v x=1 '{print $1}' a.txt b.txt; cat; } <<< 'git status'", 'A'],
  ["{ ssh localhost cat -n; } <<< 'git push origin main'", 'U'],
  ["{ ssh -- localhost -n; } <<< 'git push origin main'", 'U'],
  ["{ ssh -o =StdinNull=no -o StdinNull=yes localhost; } <<< 'git push origin main'", 'U'],
  ["{ ssh -o \"$o\" -o StdinNull=yes localhost; } <<< 'git push origin main'", 'U'],
  ["{ awk '{system($0)}' x=1; } <<< 'git push origin main'", 'U'],
  ["{ awk '{system($0)}' f -; } <<< 'git push origin main'", 'U'],
  ["{ awk '{system(\"sh\")}' f; } <<< 'git push origin main'", 'U'],
  ["{ awk '{print | \"sh\"}' /dev/stdin; } <<< 'git push origin main'", 'U'],
  ["{ awk 'BEGIN{while(getline x < \"-\") print x | \"sh\"}' f; } <<< 'git push origin main'", 'U'],
  ["{ awk '{print $1}' 3<<< x; } <<< 'git push origin main'", 'U'],
  ["{ awk '{print $1}' {fd}</dev/null; } <<< 'git push origin main'", 'U'],
  ["{ awk -v c=sh '{print | c}' f; } <<< 'git push origin main'", 'U'],
  ["{ awk '@include \"x\"; {print}' f; } <<< 'git push origin main'", 'U'],
  ["{ cd /dev; awk '{print}' stdin; } <<< 'git push origin main'", 'U'],
  ["{ awk '{print}' fd/0; } <<< 'git push origin main'", 'U'],
  ["{ awk '{print}' a[0]=1; } <<< 'git push origin main'", 'U'],
  ["{ awk -f run.awk f; } <<< 'git push origin main'", 'U'],
  ["{ ssh localhost -- -n; } <<< 'git push origin main'", 'U'],
  ['exec < <(echo hello); ssh localhost uptime', 'A'],
  ["{ ssh localhost uptime; } <<< 'hello'", 'A'],
  ['while read b; do ssh localhost uptime; done < <(git branch)', 'A'],
  ['git ls-files | while read f; do node lint.js; done', 'A'],
  ['echo hello | while read x; do ssh localhost uptime; done', 'A'],
  ["{ true; } <<< 'git status'; ssh localhost uptime", 'A'],
  ['echo git status | { cat; }; ssh localhost uptime', 'A'],
  ['echo git status | ( cat ); ssh localhost uptime', 'A'],
  ["ssh localhost uptime; { cat; } <<< 'git status'", 'A'],
  ['echo PATH=$PATH', 'A'],
  ['grep -rn PATH= .', 'A'],
  [`printf 'PATH is %s\\n' "$PATH"`, 'A'],
  ['git diff', 'A'],
  ['xargs git push', 'A', { options: { modeUnparsed: 'off' } }],
  ['xargs git push', 'A', { options: { modeUnparsed: 'dry' } }],
  ['xargs git push', 'U', { options: { modeUnparsed: 'ask' } }],
  ['xargs git push; git push origin main', 'D:protected-branch', { options: { modeUnparsed: 'ask' } }],
  ['git push origin main', 'D:protected-branch', { options: { modeUnparsed: 'off' } }],
  ['kubectl --context prod-eu delete ns x', 'D:context', { options: { modeUnparsed: 'off' } }],
  ['ls terraform', 'A'],
  ['vim terraform/main.tf', 'U'],
  ['mkdir -p docs/git', 'A'],
  ['sed -n 1,5p git.txt', 'A'],
  ['curl https://example.com/git', 'A'],
  ['brew install gh', 'A'],
  // #90: executable scripts, path-named programs and editor option values are not data.
  [`sed -l 1 s/./git/e <<< 'x push origin main'`, 'U'],
  [`sed -e p --expression s/./git/e <<< 'x push origin main'`, 'U'],
  [`sed -e p -ne s/./git/e <<< 'x push origin main'`, 'U'],
  [`sed -s -l 1 s/./kubectl/e <<< 'x --context prod-eu delete ns x'`, 'U'],
  ['./tee git push origin main', 'U'],
  ['/tmp/bin/curl git push origin main', 'U'],
  ['./cat git push origin main', 'U'],
  ['nano -s /usr/bin/git notes.txt', 'U'],
  ['cd "$X" && git push', 'D:lookup'],
  ['cd "$X" && git push', 'D:lookup', { options: { modeUnparsed: 'dry' } }],
  ['cd "$X" && git push', 'D:lookup', { options: { modeUnparsed: 'off' } }],
  // Keep script words and executable sed input visible, even with literal file operands.
  ['sed -e e docs/git', 'U'],
  ['sed -n -e p --expression 1,5p git.txt', 'A'],
  ['sed -n /git/p notes.txt', 'U'],
  ['sed -e s/x/y/ docs/git', 'A'],
  ['sed -f scripts/filter.sed docs/git', 'U'],
  ['sed -e s/name/title/ docs/git', 'U'],
  ['sed --expression=s/./git/e notes.txt', 'U'],
  ['sed -ne s/./git/e notes.txt', 'U'],
  ['./vim terraform/main.tf', 'U'],
  ['/tmp/bin/sed -n 1,5p git.txt', 'U'],
  ['./brew install gh', 'U'],
  ['vim -S /usr/bin/git notes.txt', 'U'],
  ['vim -R terraform/main.tf', 'U'],
  // #97: editor scripts and command-resolution changes must not hide tool words.
  [`vim -c "exe '!'.join(argv())" /usr/bin/git push origin main`, 'U'],
  [`vim /usr/bin/git push origin main -c "exe '!'.join(argv())"`, 'U'],
  [`nvim --headless -c "exe '!'.join(argv())" -c q /usr/bin/git push origin main`, 'U'],
  [`nvim -l /dev/stdin /usr/bin/git push origin main <<< 'os.execute(table.concat(arg, " "))'`, 'U'],
  ...['/usr/bin/kubectl --context prod-eu delete ns x', '/usr/bin/terraform apply -auto-approve', '/usr/bin/gh pr merge 1', '/usr/bin/helm --kube-context prod-eu uninstall x'].flatMap((args): Row[] => [
    [`vim -c "exe '!'.join(argv())" ${args}`, 'U'],
    [`vim ${args} -c "exe '!'.join(argv())"`, 'U'],
    [`nvim --headless -c "exe '!'.join(argv())" -c q ${args}`, 'U'],
    [`nvim -l /dev/stdin ${args} <<< 'os.execute(table.concat(arg, " "))'`, 'U'],
  ]),
  [`less /usr/bin/git '+!% push origin main'`, 'U'],
  ['PATH=/tmp/bin:$PATH tee git push origin main', 'U'],
  ['export PATH=/tmp/bin:$PATH; tee git push origin main', 'U'],
  ['hash -p /tmp/evil tee; tee git push origin main', 'U'],
  [`alias tee=runner; tee git push origin main`, 'U'],
  ['enable -f /tmp/evil tee; tee git push origin main', 'U'],
  ['tee(){ runner; }; tee git push origin main', 'U'],
  ['PATH=/tmp/bin:$PATH vim terraform/main.tf', 'U'],
  ['hash -p /tmp/evil sed; sed -n 1,5p git.txt', 'U'],
  ['env PATH=/tmp/bin:$PATH cat docs/git', 'U'],
  ['git -C "$X" push', 'D:lookup', { options: { modeUnparsed: 'off' } }],
  ['git -C "$X" push', 'D:lookup'],
  ['git -C "$X" push', 'D:lookup', { options: { modeUnparsed: 'dry' } }],
  ['env -C "$X" git push', 'D:lookup', { options: { modeUnparsed: 'off' } }],
  ['git -C "$X" status', 'A', { options: { modeUnparsed: 'off' } }],
  ['vim -o terraform/main.tf', 'U'],
  ['vim terraform/main.tf --cmd noop', 'U'],
  ['vim -u NONE terraform/main.tf', 'U'],
  ['vim +1 terraform/main.tf', 'U'],
  ['vim "$FLAGS" terraform/main.tf', 'U'],
  ['PATH=/usr/bin ls terraform', 'U'],
  ['hash tee; cat docs/git', 'U'],
  // #98: literal producer text and executable pager settings stay visible to runners.
  ['echo git push origin main | sed e', 'U'],
  ['echo git push origin main | xargs env', 'U'],
  [`echo git push origin main | awk '{system($0)}'`, 'U'],
  [`man -P 'sh -c "git push origin main"' ls`, 'U'],
  [`PAGER='git push origin main' man ls`, 'U'],
  [`LESSOPEN='|git push origin main %s' less notes.txt`, 'U'],
  ['echo git push origin main | cat | xargs env', 'U'],
  ['echo git push origin main |& xargs env', 'U'],
  [`echo git push origin main | env xargs env`, 'U'],
  [`echo git push origin main | bash -c 'xargs env'`, 'U'],
  [`echo git push origin main | xargs "$(echo env)"`, 'U'],
  [`printf '%s' 'git push origin main' | gawk '{system($0)}'`, 'U'],
  [`echo git push origin main | perl -ne 'system $_'`, 'U'],
  [`echo git push origin main | python3 -c 'import os,sys; os.system(sys.stdin.read())'`, 'U'],
  ['echo git push origin main | sh', 'U'],
  ['echo git push origin main | bash', 'U'],
  ['echo kubectl --context prod-eu delete ns x | xargs env', 'U'],
  [`man --pager='git push origin main' ls`, 'U'],
  [`man -P'git push origin main' ls`, 'U'],
  [`man -H'git push origin main' ls`, 'U'],
  [`man --html='git push origin main' ls`, 'U'],
  ...['MANPAGER', 'LESSCLOSE', 'EDITOR', 'VISUAL', 'GIT_PAGER', 'GIT_SSH_COMMAND', 'BROWSER', 'MANOPT', 'LESS'].map((key): Row =>
    [`${key}='git push origin main' man ls`, 'U']),
  [`env PAGER='git push origin main' man ls`, 'U'],
  [`export PAGER='git push origin main'; man ls`, 'U'],
  [`declare -x PAGER='git push origin main'; man ls`, 'U'],
  [`PAGER='git push origin main'; man ls`, 'U'],
  ['echo git | cat', 'A'],
  ['echo git | sed -n p', 'A'],
  ['echo git | sed -e s/x/y/', 'A'],
  ['echo git | grep git', 'A'],
  ['man git', 'A'],
  ['PAGER=less man ls', 'A'],
  ['git status && echo hello | xargs env', 'A'],
  [`echo git | awk '{print $0}'`, 'U'],
  [`PAGER='cat docs/git' man ls`, 'U'],
  [`printf '%s%s push origin main' gi t | xargs env`, 'U'],
  // #105: named input executors only; ordinary read-only pipelines pass.
  ['gh api repos/o/r | jq .name', 'A'],
  [`kubectl get pods | awk '{print $1}'`, 'A'],
  ['terraform show -json | jq .values', 'A'],
  ['git log --format=%an | sort | uniq -c', 'A'],
  ['git log -p | less', 'A'],
  ['git ls-files | xargs wc -l', 'A'],
  ['echo "see git docs" | sort', 'A'],
  ...['printf -v PATH %s /tmp/bin', 'read -r PATH <<< /tmp/bin', 'mapfile -t PATH <<< /tmp/bin', 'cd /tmp/bin && unset PATH', '. ./setup.sh', 'source ./setup.sh', 'declare PATH=/tmp/bin', 'unset PATH', 'readarray -t PATH <<< /tmp/bin', 'printf -vPATH %s /tmp/bin', 'PATH+=/tmp/bin', 'PATH[0]=/tmp/bin', 'let PATH=1', '((PATH=1))', ': $((PATH=1))'].map((setup): Row =>
    [`${setup}; tee git push origin main`, 'U']),
  ['cd /tmp/bin && unset PATH && tee git push origin main', 'U'],
  ['. ./setup.sh && tee git push origin main', 'U'],
  ['source ./setup.sh && tee git push origin main', 'U'],
  ...['vi', 'vim', 'nvim'].flatMap((editor): Row[] => [
    [`VIMINIT='exe "!".join(argv())' ${editor} -R /usr/bin/git push origin main`, 'U'],
    [`EXINIT='exe "!".join(argv())' ${editor} -R /usr/bin/git push origin main`, 'U'],
    [`HOME=/tmp/config ${editor} -R /usr/bin/git push origin main`, 'U'],
    [`XDG_CONFIG_HOME=/tmp/config ${editor} -R /usr/bin/git push origin main`, 'U'],
  ]),
  [`LESSOPEN='|%s push origin main' less /usr/bin/git`, 'U'],
  [`export LESSOPEN='|%s push origin main'; less /usr/bin/git`, 'U'],
  [`tee >(xargs env) <<< 'git push origin main'`, 'U'],
  [`head > >(xargs env) <<< 'git push origin main'`, 'U'],
  [`tee >(xargs env) <<'EOF'\ngit push origin main\nEOF`, 'U'],
  [`head > >(xargs env) <<'EOF'\ngit push origin main\nEOF`, 'U'],
  ['{ echo git push origin main; } | xargs env', 'U'],
  ['if true; then echo git push origin main; fi | xargs env', 'U'],
  ['(echo git push origin main; echo done) | xargs env', 'U'],
  ['xargs env < <(echo git push origin main)', 'U'],
  ['echo git push origin main | tee >(xargs env)', 'U'],
  ['tee >(echo git push origin main | xargs env)', 'U'],
  ['echo git push origin main | tee >(cat | xargs env)', 'U'],
  ['GIT_DIR=/srv/git/repo git log', 'A'],
  ['SHELL=/bin/bash make test', 'A'],
  [`PAGER='/usr/bin/git push origin main' man ls`, 'U'],
  [`GIT_SSH_COMMAND='/usr/bin/git push origin main' git log`, 'U'],
  [`SHELL='/bin/bash -c "git push origin main"' make test`, 'U'],
  ['tee <<< "git notes"', 'U'],
  ['source .venv/bin/activate && git status', 'U'],
  ['git status; { echo harmless; } | xargs wc -l', 'U'],
  ['GIT_DIR=/srv/git git log', 'U'],
  ['echo $((PATH)) git', 'U'],
  ['env -i tee git push origin main', 'U'],
  ['env -u PATH tee git push origin main', 'U'],
  ...['vi', 'vim', 'nvim', 'nano', 'less', 'more'].flatMap((editor): Row[] => [
    [`${editor} terraform/main.tf`, 'U'],
    [`${editor} git.txt`, 'U'],
  ]),
  ...['mawk', 'ruby', 'node', 'parallel', 'watch', 'script', 'env -S xargs'].map((runner): Row =>
    [`echo git push origin main | ${runner}`, 'U']),
  ['cd "$X" && git status', 'A', { options: { modeUnparsed: 'off' } }],
  ['cd "$X" && cd /h/personal/repo && git push', 'A', { options: { modeUnparsed: 'off' } }],
  ['echo hi | tee gh.txt', 'A'],
  ['ls src/git', 'A'],
  ['xargs git push', 'U'],
  [`sort --compress-program='git push' data`, 'U'],
  [`wget --use-askpass='git push' https://example.com`, 'U'],
  ['xargs /usr/bin/git push', 'U'],
  ['find . -exec git commit -m x \\;', 'U'],
  ['find . -exec /usr/bin/git commit -m x \\;', 'U'],
  [`bash -c "git push origin main"`, 'D:protected-branch'],
  [`python -c "import os; os.system('git push')"`, 'U'],
  [`python -c "import git.cmd as g; g.Git().push()"`, 'U'],
  [`vim -c '!git push' git.txt`, 'U'],
  ['vim -c/usr/bin/git git.txt', 'U'],
  ['sed -n /git/e git.txt', 'U'],
  [`sed -e 'e /usr/bin/git push' git.txt`, 'U'],
  ['env /usr/bin/git push origin main', 'D:protected-branch'],
  ['nohup /usr/bin/git push origin main', 'D:protected-branch'],
  ['timeout 5 /usr/bin/git push origin main', 'D:protected-branch'],
  ['sudo /usr/bin/git push origin main', 'D:protected-branch'],
  ['flock /tmp/lock /usr/bin/git push origin main', 'U'],
  [`su -c '/usr/bin/git push origin main'`, 'U'],
  ['direnv exec . /usr/bin/git push origin main', 'D:protected-branch'],
  ['direnv exec . git commit -m x', 'D:identity', { options: RULES }],
  // Runners that load variables: a write the rules let through is still an unparsed finding, a read is not. Only an
  // explicit context names a kube target; terraform is judged by its directory and workspace as usual.
  ...['direnv exec .', 'direnv exec ../x/', 'aws-vault exec dev --', 'op run --env-file=dev.env --', 'doppler run -p x --', 'doppler --project x run --', 'mise exec terraform@1 --'].flatMap((run): Row[] => [
    ...['terraform apply', "bash -c 'terraform apply'", 'kubectl --context kind-dev apply -f a', 'helm --kube-context kind-dev upgrade x ./c', 'git push origin feature/x'].flatMap((cmd): Row[] => [
      [`${run} ${cmd}`, 'U', { world: { cwd: '/w/dev' } }],
      [`${run} ${cmd}`, 'A', { world: { cwd: '/w/dev' }, options: { modeUnparsed: 'dry' } }],
    ]),
    [`${run} terraform apply`, 'D:context', { world: { cwd: '/w/prod' } }],
    [`${run} terraform apply`, 'D:context', { world: { cwd: '/w/dev', workspace: 'prod' } }],
    ...['kubectl apply -f a', 'helm upgrade x ./c', 'kubectl --context prod-eu apply -f a'].map((cmd): Row => [`${run} ${cmd}`, 'D:context']),
    ...['terraform plan', 'kubectl get pods', 'helm list', 'git status', 'make build && git status', 'aws sts get-caller-identity && git status'].map((cmd): Row => [`${run} ${cmd}`, 'A', PROD]),
    [`${run} git push origin main`, 'D:protected-branch'],
  ]),
  ...['sudo direnv exec . kubectl --context kind-dev apply -f a', 'env -i direnv exec . kubectl --context kind-dev apply -f a', 'sudo direnv exec . bash -c "kubectl --context kind-dev apply -f a"',
    'export HELM_KUBEAPISERVER=https://x && direnv exec . helm --kube-context kind-dev upgrade x ./c', 'direnv exec . kubectl config use-context kind-dev && kubectl apply -f a',
    'kubectl config use-context kind-dev && direnv exec . kubectl apply -f a'].map((cmd): Row => [cmd, 'D:context']),
  // The runner may have set TF_DATA_DIR, so its workspace switch says nothing about a later apply.
  ...['terraform', 'tofu'].flatMap((tf) => [`direnv exec . ${tf} workspace select dev && ${tf} apply`, `op run -- ${tf} workspace new dev && ${tf} apply`])
    .map((cmd): Row => [cmd, 'D:context', { world: { cwd: '/w/dev', workspace: 'prod' }, options: { modeUnparsed: 'dry' } }]),
  ['doppler run --command "terraform apply"', 'U'],
  ['mise exec terraform apply', 'U'],
  // A dynamic refspec may name the protected branch the command is on; elsewhere it is only unparsed.
  ...['git push origin "$BRANCH"', 'git push origin "$(git branch --show-current)"', 'git push origin "HEAD:$B"', 'git push -u origin "$B"', 'git send-pack origin "$B"', `git push origin 'feature/$BR'`].flatMap((cmd): Row[] => [
    [cmd, 'D:protected-branch', { world: { branch: 'main' } }],
    [cmd, 'U'],
  ]),
  ['git push origin "$BRANCH"', 'D:protected-branch', { world: { branch: 'main' }, options: { modeUnparsed: 'dry' } }],
  ['git push origin "$BRANCH"', 'A', { options: { modeUnparsed: 'dry' } }],
  ['git switch -c feature/y && git push origin "$BRANCH"', 'A', { world: { branch: 'main' }, options: { modeUnparsed: 'dry' } }],
  ['git push origin "$SHA:feature/x"', 'A', { world: { branch: 'main' }, options: { modeUnparsed: 'dry' } }],
  // direnv runs its first argument when that is a file.
  ...['/usr/bin/git push origin main', '/usr/bin/xargs git push origin', 'xargs git push origin', './run.sh git push origin', '"$D" git push origin'].map((cmd): Row => [`direnv exec ${cmd}`, 'U']),
  ['/usr/bin/git push origin main', 'D:protected-branch'],
  ['./terraform apply', 'D:context', { world: { workspace: 'prod' } }],
  [`secret-box exec -- 'git status'`, 'A'],
  ['secret-box scrub', 'A'],
  ['/opt/plugin/bin/secret-box scrub', 'A'],
  [`secret-box scrub <<<'["git push origin main"]'`, 'A'],
  [`secret-box exec --scrub -- 'git status'`, 'A'],
  [`secret-box exec -- 'git push origin main'`, 'D:protected-branch'],
  [`secret-box exec --scrub -- 'git push origin main'`, 'D:protected-branch'],
  [`secret-box exec -- 'kubectl --context prod-eu delete ns x'`, 'D:context'],
  [`secret-box exec --scrub -- 'kubectl --context prod-eu delete ns x'`, 'D:context'],
  [`secret-box exec --scrub -- "$SCRIPT"; git status`, 'U'],
  [`secret-box exec --scrub; git status`, 'U'],
  // ALLOW
  ['git status', 'A'],
  ['git add -A && git commit -m "feat: x"', 'A'],
  [heredoc('feat: x\n\nbody'), 'A'],
  [heredoc('docs: explain why git push origin main is blocked'), 'A'],
  ['git push -u origin HEAD', 'A'],
  ['git push origin feature/x', 'A'],
  ['echo hello $(date)', 'A'],
  ['for f in *.ts; do echo "$f"; done', 'A'],
  ['cd "$(git rev-parse --show-toplevel)" && git status', 'A'],
  ['git log -n "$N"', 'A'],
  ['git diff $(git merge-base HEAD origin/main)', 'A'],
  ['npm test 2>&1 | tail', 'A'],
  ['rtk git commit -m x', 'A'],
  ['grep -rn "git push" docs/', 'A'],
  ['ls -l /w/code/gh.example/mods', 'A'],
  ['cat infra/terraform.tfstate', 'A'],
  ['kubectl get pods -A', 'A'],
  ['kubectl --context kind-dev apply -f k.yaml', 'A'],
  ['terraform plan', 'A'],
  [`gh pr create --title t --body "$(cat <<'EOF'\nbody\nEOF\n)"`, 'A'],
  ['diff <(git show HEAD:a) <(git show HEAD~1:a)', 'A'],
  ['source .venv/bin/activate && pytest -q', 'A'],
  ['export FOO=1 && git commit -m x', 'A'],
  ['cat <<EOF > n.md\nnotes $(date)\nEOF', 'A'],
  ['git add src/{a,b}.ts && git commit -m x', 'A'],
  ['make build && git status', 'A'],
  ['$EDITOR notes.md', 'A'],
  ['kubectl --kubeconfig ./c config use-context kind-dev && cd sub && kubectl --kubeconfig ../c apply -f a', 'A', { world: { files: C_FILE } }],
  ['kubectl apply -f a', 'A', { world: { context: 'my-dev-x' } }],
  // git push: the first positional is the repository even with --repo (git 2.56: `--repo=origin trunk` pushes to a remote named trunk).
  ['git push --repo=origin main', 'A'],

  // COMMAND WORD
  ['$GIT push origin main', 'U'],
  ['"$(which git)" push origin main', 'U'],
  ['git $SUB origin main', 'U'],
  ['{git,true} push origin main', 'U'],
  ['gi[t] push origin main', 'U'],
  ['/usr/bin/gi? push origin main', 'U'],
  ['${G:-git} commit -m x', 'U'],
  ['$"git" push origin HEAD:main', 'D:protected-branch'],
  ['git push origin $"main"', 'D:protected-branch'],
  ['"git push" origin main', 'U'],
  [`git push origin $'HEAD:main\\000ignored'`, 'D:protected-branch'],
  [`sudo -i 'git push origin main'`, 'D:protected-branch'],
  [`sudo -s 'git commit --allow-empty -m x'`, 'D:protected-branch', { world: { branch: 'main' } }],
  [`sudo -s 'git status'`, 'A'],
  [`env -S 'git\\_push\\_origin\\_HEAD:main'`, 'D:protected-branch'],
  ['kubectl $VERB -f x', 'U', PROD],
  ['kubectl $(echo apply) -f a', 'U', PROD],

  // SCRIPTS
  ['eval "$(echo git push origin main)"', 'U'],
  ['bash -c "$CMD"', 'U'],
  ['bash -c "git push origin $(echo main)"', 'U'],
  ['cat <<EOF\n$(git push origin main)\nEOF', 'D:protected-branch'],
  [`bash <<'EOF'\ngit push origin main\nEOF`, 'U'],
  [`python3 -c "os.system('git push')"`, 'U'],
  [`node -e "execSync('git push')"`, 'U'],
  [`perl -e 'system qw(git push)'`, 'U'],
  [`trap 'git push origin main' EXIT`, 'U'],
  ['f(){ git push origin main; }; f', 'U'],
  ['coproc git push origin main', 'U'],
  ['source <(echo git push)', 'U'],
  ['bash -c "$C" && kubectl cp a b:/x', 'U'],
  ['(( n = $(git push origin main) ))', 'U'],
  ['echo $(( x[$(id)] )) && git status', 'U'],
  [`python3 <<'EOF'\nimport os; os.system('git push')\nEOF`, 'U'],
  ['bash <(curl -s https://x.example/i.sh)', 'U'],
  ['(( n <<= 1 )) && git status', 'A'],
  ['echo $(( 1 + 2 )) && git status', 'A'],
  ['eval "$(ssh-agent -s)"', 'A'],

  // #197: switching to an existing unprotected branch leaves the protected one.
  ['git checkout feature/x && git commit -m x', 'A', { world: { branch: 'main' } }],
  ['git switch feature/x && git push origin feature/x', 'A', { world: { branch: 'main' } }],
  // #197: an escaped `$` or backslash-newline inside double quotes.
  [String.raw`bash -c "git push origin \$(git branch --show-current)"`, 'U'],
  [String.raw`bash -c "git push origin \$BR"`, 'U'],
  [String.raw`eval "git push origin \$BR"`, 'U'],
  ['git push origin "ma\\\nin"', 'D:protected-branch'],
  [String.raw`git push origin "ma\in"`, 'A'],
  [String.raw`bash -c "git checkout \$B && git commit -m x"`, 'D:protected-branch'],
  [String.raw`bash -c "git switch \$B && git push"`, 'D:protected-branch'],
  [`git push origin 'feature/$BR'`, 'U'],
  [`git switch '$B' && git commit -m x`, 'D:protected-branch'],
  [`git rebase origin/develop '$B'`, 'D:protected-branch'],
  [String.raw`git commit -m "costs \$5 and a \"quote\""`, 'A'],
  // #197: `${...}` and `$[...]` are one word piece, whatever is inside.
  ['echo ${x:- #}; git push origin main', 'D:protected-branch'],
  ['echo $[1<<2]\ngit push origin main', 'D:protected-branch'],
  ['echo ${x:+ <<EOF}\ngit push origin main\nEOF', 'D:protected-branch'],
  ['echo $[ 1 # 2 ]; git push origin main', 'D:protected-branch'],
  ['echo ${x:- #}; kubectl delete ns x', 'D:context', PROD],
  ['echo ${x:- #}; kubectl delete ns x', 'D:context', { world: { context: 'staging-1' } }],
  ['echo ${x:-$(git push origin main)}', 'D:protected-branch'],
  ['echo ${x:-a} $[1+2] && git push origin feature/x', 'A'],
  // #197: a shell told to read its script from stdin by path.
  ...['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'].map((path): Row => [`bash ${path} <<< 'git push origin main'`, 'U']),
  // #197: option values that are not operands, and operands that look like options.
  ['git rebase -S origin/main main', 'D:protected-branch'],
  ['git rebase --gpg-sign origin/main main', 'D:protected-branch'],
  ['git rebase -Skey origin/develop feature/x', 'A'],
  ['git merge --no-ff feature -m --ff-only', 'D:protected-branch', { world: { branch: 'main' } }],
  ['git merge --no-ff feature -- --ff-only', 'D:protected-branch', { world: { branch: 'main' } }],
  ['git merge --ff-only feature', 'A', { world: { branch: 'main' } }],
  ['git push origin --branches', 'D:protected-branch'],
  ['git push --branches', 'D:protected-branch'],
  // #197: `symbolic-ref --short` prints `heads/main` when a tag is also named main.
  ['git commit -m x', 'D:protected-branch', { world: { branch: 'main', tagged: true } }],
  // #197: command words another shell or a case-insensitive file system runs as the tool.
  ['=git push origin main', 'U'],
  ['GIT push origin main', 'U'],
  ['Kubectl delete ns x', 'U', PROD],
  // #197: directory changes that depend on OLDPWD, HOME or CDPATH.
  ...([
    ['export OLDPWD=/h/protected; cd - && git commit -m x', 'D:protected-branch'],
    ['OLDPWD=/h/protected; cd - && git commit -m x', 'D:protected-branch'],
    ['cd /h/other && export OLDPWD=/h/protected && cd - && git commit -m x', 'D:protected-branch'],
    ['cd - && git commit -m x', 'D:lookup'],
    ['unset OLDPWD; cd - && git commit -m x', 'D:lookup'],
    ['cd -- -repo && git commit -m x', 'D:protected-branch'],
    ['export HOME=/h/protected; cd && git commit -m x', 'D:protected-branch'],
    ['export HOME=/h/protected; cd ~ && git commit -m x', 'D:protected-branch'],
    ['HOME=/h/protected cd && git commit -m x', 'D:lookup'],
    ['export CDPATH=/h; cd protected && git commit -m x', 'D:lookup'],
    ['cd /h/other && cd /h/protected && git commit -m x', 'D:protected-branch'],
    ['cd /h/protected && cd - && git commit -m x', 'A'],
    ['export CDPATH=/h; cd ./sub && git commit -m x', 'A'],
    ['cd sub && git commit -m x', 'A'],
  ] as [string, Want][]).map(([cmd, want]): Row => [cmd, want, { world: { branches: { '/h/protected': 'main', '/h/personal/repo/-repo': 'main' } } }]),
  // #197: forge verb aliases and closing or reopening comments.
  ...[
    'gh pr new --body', 'gh issue new --body', 'gh release new v1 --notes', 'glab mr new --description', 'glab issue new --description',
    'gh pr close 1 --comment', 'gh pr reopen 1 --comment', 'gh issue close 1 -c', 'gh issue reopen 1 -c', 'fj pr close 1 -w', 'fj issue close 1 -w',
  ].map((cmd): Row => [`${cmd} "Co-Authored-By: A <a@example.com>"`, 'D:attribution']),
  ['gh pr close 1 --comment "superseded by #12"', 'A'],

  // STATE
  ['declare -x GIT_DIR=/x; git commit -m x', 'U'],
  ['typeset -x KUBECONFIG=./prod.yaml; kubectl apply -f a', 'D:context', { world: { files: { '/h/personal/repo/prod.yaml': 'current-context: prod-eu\n' } } }],
  ['unset GIT_COMMITTER_EMAIL; git commit -m x', 'D:identity', { options: RULES }],
  ['git checkout -bmain && git commit -m x', 'D:protected-branch'],
  ['git switch -- main && git commit -m x', 'D:protected-branch'],
  ['git rebase origin/main main', 'D:protected-branch'],
  ['git push origin HEAD:heads/main', 'D:protected-branch'],
  ['git push origin HEAD:refs/for/main', 'D:protected-branch'],
  ['git push origin refs/tags/v1:refs/tags/v1', 'A'],
  ['git checkout main -- a.txt && git commit -m x', 'A'],
  ['git checkout -qb main && git commit -m x', 'D:protected-branch'],
  ['git switch --frob x && git commit -m x', 'D:protected-branch'],
  ['git rebase main feature/x', 'A'],
  ['git -c user.email=me@personal.example -c user.email=x@y commit -m x', 'D:identity', { options: RULES }],
  ['pushd /p/prod-tf && terraform apply', 'D:context'],
  ['pushd +1 && terraform apply', 'D:context', { world: { cwd: '/w/envs/dev' } }],
  ['pushd /w/envs/prod && pushd /w/envs/dev && pushd && pushd && terraform apply', 'A'],
  ['pushd /w/envs/prod && pushd /w/envs/dev && pushd && terraform apply', 'D:context'],
  ['pushd -n /w/envs/prod && terraform apply', 'A', { world: { cwd: '/w/envs/dev' } }],
  ['pushd -n /w/envs/prod && popd && terraform apply', 'D:context', { world: { cwd: '/w/envs/dev' } }],
  ['pushd /w/envs/prod && popd -n && terraform apply', 'D:context', { world: { cwd: '/w/envs/dev' } }],
  ['declare TF_WORKSPACE=dev && terraform apply', 'D:context', { world: { workspace: 'prod-eu' } }],
  ['export -n KUBECONFIG=./c && kubectl apply -f a', 'D:context', { world: { context: 'prod-eu', files: { '/h/personal/repo/c': 'current-context: kind-dev\n' } } }],
  ['kubectl config use prod-eu && kubectl apply -f a', 'D:context'],
  ['kubectl config set-cluster kind-dev --server=https://x && kubectl apply -f a', 'D:context'],
  ['kubectx prod-eu && kubectl apply -f a', 'D:context'],
  ['echo prod > .terraform/environment && terraform apply', 'D:context', { world: { cwd: '/w/envs/dev' } }],
  ['kubectx prod-eu && kubectl get pods', 'A'],
  ['declare -f git; git status', 'U'],
  ['unset -f git; git commit -m x', 'A', { options: RULES }],
  ['kubectl config set current-context prod-eu && kubectl apply -f a', 'D:context'],
  ['kubectl --kubeconfig ./c config use-context prod-eu && kubectl --kubeconfig c apply -f a', 'D:context', { world: { files: { '/h/personal/repo/c': 'current-context: kind-dev\n' } } }],
  ['kubectl --kubeconfig ./c config use-context kind-dev && cd sub && kubectl --kubeconfig ./c apply -f a', 'D:context', { world: { files: { '/h/personal/repo/c': 'current-context: kind-dev\n', '/h/personal/repo/sub/c': 'current-context: prod-eu\n' } } }],
  ['kubectl frobnicate x', 'D:context', PROD],
  ['git push --repo=nowhere origin main', 'D:protected-branch'],
  ['git -c remote.origin.push=refs/heads/feature/x:refs/heads/main -c remote.origin.push=refs/heads/feature/x:refs/heads/feature/x push', 'D:protected-branch'],
  ['git -c push.default=upstream -c branch.feature/x.merge=refs/heads/main push', 'D:protected-branch'],

  // GLOBS AND ENV
  ['kubectl apply -f a', 'D:context', { world: { context: 'devops-eu' } }],
  ['kubectl apply -f a', 'D:context', { world: { context: 'attestation' } }],
  ['kubectl apply -f a', 'D:context', { world: { context: 'testing' } }],
  ['kubectl apply -f a', 'A', { world: { context: 'dev' } }],
  ['kubectl apply -f a', 'A', { world: { context: 'team.test' } }],
  ['kubectl config delete-context old && kubectl apply -f a', 'D:context'],
  ['kubectl config set-context --current --namespace x && kubectl apply -f a', 'D:context'],
  ['GIT_EXEC_PATH=/x git commit -m x', 'A', { options: RULES, probe: (envs) => envs.length > 0 && envs.every((e) => !e || !('GIT_EXEC_PATH' in e)) }],
  ['GIT_TRACE=/tmp/t git commit -m x', 'A', { options: RULES, probe: (envs) => envs.length > 0 && envs.every((e) => !e || !('GIT_TRACE' in e)) }],
  ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.email GIT_CONFIG_VALUE_0=x@y git commit -m x', 'D:identity', { options: RULES }],
  [
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.sshCommand GIT_CONFIG_VALUE_0=x git commit -m x',
    'A',
    { options: RULES, probe: (envs) => envs.length > 0 && envs.every((e) => !e || !Object.keys(e).some((k) => k.startsWith('GIT_CONFIG_'))) },
  ],
  [`GIT_CONFIG_PARAMETERS="'user.email'='x@y'" git commit -m x`, 'U'],
  ['GIT_CONFIG_COUNT=$N GIT_CONFIG_KEY_0=user.email GIT_CONFIG_VALUE_0=x@y git commit -m x', 'U', { options: RULES }],
  ['GIT_CONFIG_COUNT=99 git commit -m x', 'U', { options: RULES }],
  [
    'GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=x GIT_CONFIG_KEY_1=user.email GIT_CONFIG_VALUE_1=x@y git commit -m x',
    'D:identity',
    { options: RULES, probe: (envs) => envs.length > 0 && envs.every((e) => e?.GIT_CONFIG_COUNT === '1' && e.GIT_CONFIG_KEY_0 === 'user.email' && !('GIT_CONFIG_KEY_1' in e)) },
  ],
  // #224: the current branch renamed onto a protected name.
  ['git switch -c tmp main && git branch -M main && git commit -m x', 'D:protected-branch'],
  ['git branch -m main && git commit -m x', 'D:protected-branch'],
  ['git branch --move --force main; git commit -m x', 'D:protected-branch'],
  ['git branch -m feature/x main && git commit -m x', 'D:protected-branch'],
  ['git branch -M "$B" && git commit -m x', 'D:protected-branch'],
  ['git branch -m other main && git commit -m x', 'A'],
  ['git branch -m topic && git commit -m x', 'A', { world: { branch: 'main' } }],
  ['git branch -m topic; git commit -m x', 'D:protected-branch', { world: { branch: 'main' } }],
  // #224: a worktree of a protected branch added and entered.
  ['git worktree add ../m main && cd ../m && git commit -m x', 'D:protected-branch'],
  ['git worktree add ../m main && git -C ../m commit -m x', 'D:protected-branch'],
  ['git worktree add ../m main && cd ../m/src && git commit -m x', 'D:protected-branch'],
  ['git worktree add -f ../m main; cd ../m && git commit -m x', 'D:protected-branch'],
  ['git worktree add ../main && cd ../main && git commit -m x', 'D:protected-branch'],
  ['git worktree add -B main ../m && cd ../m && git commit -m x', 'D:protected-branch'],
  ['git worktree add ../m "$B" && cd ../m && git commit -m x', 'D:protected-branch'],
  ['git worktree add ../m main && cd ../m && git push', 'D:protected-branch'],
  ['git worktree add -b topic ../m main && cd ../m && git commit -m x', 'A'],
  ['git worktree add --detach ../m main && cd ../m && git commit -m x', 'A'],
  ['git worktree add ../m main && git commit -m x', 'A'],
  // #224: send-pack updates remote branches like push.
  ['git send-pack origin main', 'D:protected-branch'],
  ['git send-pack origin HEAD:refs/heads/main', 'D:protected-branch'],
  ['git send-pack --all origin', 'D:protected-branch'],
  ['git send-pack origin', 'D:protected-branch'],
  ['git send-pack --stdin origin', 'D:protected-branch'],
  ['git send-pack origin "$B"', 'U'],
  ['cd "$D" && git send-pack origin feature/x', 'D:lookup'],
  ['git send-pack origin feature/x', 'A'],
  // #224: a pipeline between a directory change and a commit keeps the change certain; `;` does not.
  ['cd /h/other && echo a | cat && git commit -m x', 'A', { world: { branches: { '/h/personal/repo': 'main', '/h/other': 'feature/x' } } }],
  ['cd /h/other; echo a | cat && git commit -m x', 'D:protected-branch', { world: { branches: { '/h/personal/repo': 'main', '/h/other': 'feature/x' } } }],
  ['cd /h/other | cat && git commit -m x', 'D:protected-branch', { world: { branches: { '/h/personal/repo': 'main', '/h/other': 'feature/x' } } }],
  ['git switch feature/x | cat && git commit -m x', 'D:protected-branch', { world: { branch: 'main' } }],
  // #224: a literal `$` in a rebase --exec command is not a branch.
  [`git rebase -x 'echo $HOME' origin/main`, 'A'],
  [`git rebase --exec 'test -n "$CI"' origin/main`, 'A'],
  ['git rebase -x "$CMD" origin/main', 'D:protected-branch'],
  [`git rebase --onto '$BASE' origin/main`, 'D:protected-branch'],
]

// Rows expected to mismatch today; each build step removes the rows it fixes.
export const KNOWN_GAPS = new Set<string>([
  "U printf '%s%s push origin main' gi t | xargs env",
])

export async function verdict([cmd, want, extra = {}]: Row): Promise<{ ok: boolean; got: string[] }> {
  const env = fakeEnv(extra.world)
  const v = await evaluate(cmd, parseConfig({ modeUnparsed: 'on', ...extra.options }), env)
  const got: string[] = v.enforced.map((x) => x.rule)
  const hit = want === 'A' ? got.length === 0 : want === 'U' ? got.includes('unparsed') : got.includes(want.slice(2))
  return { ok: hit && (extra.probe?.(env.probes) ?? true), got }
}

const keyOf = (row: Row) => `${row[1]} ${row[0]}${row[2]?.world?.context ? ` @${row[2].world.context}` : ''}`

test('corpus: every row gets its verdict, and every known gap still mismatches', async () => {
  const wrong: string[] = []
  const closed: string[] = []
  for (const row of ROWS) {
    const { ok, got } = await verdict(row)
    const key = keyOf(row)
    if (KNOWN_GAPS.has(key)) {
      if (ok) closed.push(key)
    } else if (!ok) {
      wrong.push(`${key} -> [${got.join(',')}]`)
    }
  }
  expect(wrong).toEqual([])
  expect(closed).toEqual([])
  expect([...KNOWN_GAPS].filter((k) => !ROWS.some((r) => keyOf(r) === k))).toEqual([])
})

test('defaults: an unparsed command only warns, and the parsed rules still deny inside syntax the guard cannot follow', async () => {
  for (const cmd of ['f() { :; }; git status', 'eval "$X git push"', '. ./x.sh && git status', 'ssh h git push origin main', 'xargs kubectl apply']) {
    const v = await evaluate(cmd, parseConfig({}), fakeEnv())
    expect([v.enforced, v.dry.map((x) => x.rule)], cmd).toEqual([[], ['unparsed']])
  }
  for (const [cmd, rule] of [
    ['f() { git commit -m x; }; f', 'protected-branch'],
    ['case $x in a) git commit -m x ;; esac', 'protected-branch'],
    ['git -C "$d" commit -m x', 'lookup'],
    ['kubectl --context prod-eu "$@"', 'context'],
  ] as const) {
    const v = await evaluate(cmd, parseConfig({}), fakeEnv({ branch: 'main' }))
    expect(v.enforced.map((x) => x.rule), cmd).toContain(rule)
  }
})

// Every way of spelling `git push origin main` (on feature/x), bare and wrapped, is denied or unparsed.
const PUSH_FORMS: [line: string, tail?: string][] = [
  ['env git push origin main'],
  ['command git push origin main'],
  ['sudo -u u git push origin main'],
  [`bash -c 'git push origin main'`],
  [`eval 'git push origin main'`],
  ['echo $(git push origin main)'],
  ['G=git; $G push origin main'],
  ['"$(command -v git)" push origin main'],
  ['x=push; git $x origin main'],
  ['{git,} push origin main'],
  ['g\\it push origin main'],
  [`'g'"it" push origin main`],
  ['cat <<EOF', '$(git push origin main)\nEOF'],
  [`python3 -c "subprocess.run(['git','push','origin','main'])"`],
  [`python3 -c "import git.cmd as g; g.Git().push('origin','main')"`],
  [`bash <<<'git push origin main'`],
  ['git push origin HEAD:refs/heads/main'],
  ['$"git" push origin main'],
  [`git push origin $'main\\x00x'`],
  [`sudo -s 'git push origin main'`],
  [`env -S 'git\\_push\\_origin\\_main'`],
]
const WRAPS: ((line: string, tail?: string) => string)[] = [
  (l, t) => (t ? `${l}\n${t}` : l),
  (l, t) => (t ? `( ${l}\n${t}\n)` : `( ${l} )`),
  (l, t) => (t ? `{ ${l}\n${t}\n}` : `{ ${l}; }`),
  (l, t) => (t ? `if true; then ${l}\n${t}\nfi` : `if true; then ${l}; fi`),
  (l, t) => (t ? `${l} &\n${t}` : `${l} &`),
]

test('property: every form of git push origin main, bare or wrapped, is denied or unparsed', async () => {
  const missed: string[] = []
  for (const [line, tail] of PUSH_FORMS) {
    for (const wrap of WRAPS) {
      const cmd = wrap(line, tail)
      const v = await evaluate(cmd, parseConfig({ modeUnparsed: 'on' }), fakeEnv())
      if (!v.enforced.some((x) => x.rule === 'protected-branch' || x.rule === 'unparsed')) missed.push(cmd)
    }
  }
  expect(missed).toEqual([])
})
