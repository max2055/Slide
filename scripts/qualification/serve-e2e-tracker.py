#!/usr/bin/env python3
"""Track descendants of one serve-e2e run across parent exit (Linux subreaper / macOS dyld interposer)."""
from __future__ import annotations
import ctypes, json, os, platform, shutil, signal, socket, subprocess, sys

PR_SET_CHILD_SUBREAPER = 36

C_SOURCE = r"""
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#if __has_feature(ptrauth_calls)
#include <ptrauth.h>
#endif
#define DYLD_INTERPOSE(_replacement, _replacee) \
    __attribute__((used)) static struct { const void *replacement; const void *replacee; } \
    _interpose_##_replacee __attribute__((section("__DATA,__interpose"))) = { \
        (const void *)(unsigned long)&_replacement, (const void *)(unsigned long)&_replacee }
#define SERVE_E2E_MAX_ARGV 128

extern char **environ;

static void record_pid(pid_t pid) {
    char buf[32];
    const char *path = getenv("SERVE_E2E_TRACK_FILE");
    int fd, n;
    if (pid <= 1 || path == NULL || path[0] == '\0') return;
    if ((fd = open(path, O_WRONLY | O_APPEND | O_CLOEXEC)) < 0) return;
    n = snprintf(buf, sizeof buf, "%ld\n", (long)pid);
    if (n > 0 && n < (int)sizeof buf) { ssize_t w = write(fd, buf, (size_t)n); (void)w; }
    close(fd);
}

static const char *replacement_shell(const char *path) {
    const char *base, *bash_path, *sh_path;
    if (path == NULL || path[0] == '\0') return NULL;
    base = strrchr(path, '/'); base = base == NULL ? path : base + 1;
    bash_path = getenv("SERVE_E2E_SHELL_BASH"); sh_path = getenv("SERVE_E2E_SHELL_SH");
    if (bash_path && bash_path[0] && strcmp(path, bash_path) != 0 &&
        (strcmp(path, "/bin/bash") == 0 || strcmp(path, "/usr/bin/bash") == 0 || strcmp(base, "bash") == 0)) return bash_path;
    if (sh_path && sh_path[0] && strcmp(path, sh_path) != 0 &&
        (strcmp(path, "/bin/sh") == 0 || strcmp(path, "/usr/bin/sh") == 0 || strcmp(base, "sh") == 0)) return sh_path;
    return NULL;
}

static int copy_token(const char *start, const char *end, char *out, size_t out_n) {
    size_t len = (size_t)(end - start);
    if (len == 0 || len >= out_n) return -1;
    memcpy(out, start, len); out[len] = '\0'; return 0;
}

static const char *shebang_shell(const char *path, char *extra, size_t extra_n) {
    char buf[256], interp[256], arg[128], *line_end, *cursor, *token_end;
    const char *base, *mapped;
    int fd; ssize_t n;
    extra[0] = '\0'; arg[0] = '\0';
    if ((fd = open(path, O_RDONLY | O_CLOEXEC)) < 0) return NULL;
    n = read(fd, buf, sizeof buf - 1); close(fd);
    if (n < 3 || buf[0] != '#' || buf[1] != '!') return NULL;
    buf[n] = '\0';
    if ((line_end = strpbrk(buf, "\n\r")) != NULL) *line_end = '\0';
    cursor = buf + 2;
    while (*cursor == ' ' || *cursor == '\t') cursor++;
    token_end = cursor; while (*token_end && *token_end != ' ' && *token_end != '\t') token_end++;
    if (copy_token(cursor, token_end, interp, sizeof interp) != 0) return NULL;
    cursor = token_end; while (*cursor == ' ' || *cursor == '\t') cursor++;
    token_end = cursor; while (*token_end && *token_end != ' ' && *token_end != '\t') token_end++;
    if (cursor != token_end && copy_token(cursor, token_end, arg, sizeof arg) != 0) return NULL;
    base = strrchr(interp, '/'); base = base == NULL ? interp : base + 1;
    if (strcmp(base, "env") == 0) return arg[0] ? replacement_shell(arg) : NULL;
    if ((mapped = replacement_shell(interp)) == NULL) return NULL;
    if (arg[0] && strlen(arg) < extra_n) memcpy(extra, arg, strlen(arg) + 1);
    return mapped;
}

static int resolve_on_path(const char *file, char *out, size_t out_n) {
    const char *path, *cursor;
    if (file == NULL || file[0] == '\0') return -1;
    if (strchr(file, '/') != NULL) {
        if (strlen(file) >= out_n) return -1;
        memcpy(out, file, strlen(file) + 1); return 0;
    }
    path = getenv("PATH"); if (path == NULL || path[0] == '\0') path = "/bin:/usr/bin";
    for (cursor = path; *cursor != '\0'; ) {
        const char *end = strchr(cursor, ':');
        size_t dir_len = end == NULL ? strlen(cursor) : (size_t)(end - cursor);
        int written = dir_len == 0 ? snprintf(out, out_n, "%s", file) : snprintf(out, out_n, "%.*s/%s", (int)dir_len, cursor, file);
        if (written > 0 && (size_t)written < out_n && access(out, X_OK) == 0) return 0;
        if (end == NULL) break;
        cursor = end + 1;
    }
    return -1;
}

static char **shell_argv(const char *shell, const char *extra, const char *script, char *const argv[], char *storage[]) {
    int count = 0, index;
    storage[count++] = (char *)shell;
    if (extra && extra[0]) storage[count++] = (char *)extra;
    if (script) storage[count++] = (char *)script;
    for (index = script == NULL ? 0 : 1; argv && argv[index]; index++) {
        if (count >= SERVE_E2E_MAX_ARGV - 1) return NULL;
        storage[count++] = argv[index];
    }
    storage[count] = NULL; return storage;
}

static uintptr_t read_uleb(const uint8_t **cursor, const uint8_t *end) {
    uintptr_t result = 0; int bit = 0;
    while (*cursor < end && bit < 64) {
        uint8_t byte = *(*cursor)++;
        result |= (uintptr_t)(byte & 0x7f) << bit;
        if ((byte & 0x80) == 0) return result;
        bit += 7;
    }
    return 0;
}

static void *walk_trie(const uint8_t *start, const uint8_t *node, const uint8_t *end, const char *symbol, uintptr_t base) {
    const uint8_t *cursor = node, *children;
    uintptr_t terminal; uint8_t count, index;
    if (cursor < start || cursor >= end) return NULL;
    terminal = read_uleb(&cursor, end); children = cursor + terminal;
    if (symbol[0] == '\0') {
        if (terminal == 0 || cursor >= end || (read_uleb(&cursor, end) & 0x08) != 0) return NULL;
        return (void *)(base + read_uleb(&cursor, end));
    }
    if (children >= end) return NULL;
    count = *children++;
    for (index = 0; index < count; index++) {
        const char *edge = (const char *)children;
        size_t length = strnlen(edge, (size_t)(end - children)), matched = 0;
        uintptr_t offset;
        children += length + 1;
        if (children > end) return NULL;
        offset = read_uleb(&children, end);
        while (matched < length && symbol[matched] && symbol[matched] == edge[matched]) matched++;
        if (matched == length && offset < (uintptr_t)(end - start)) return walk_trie(start, start + offset, end, symbol + matched, base);
    }
    return NULL;
}

static void *find_export(const char *image_name, const char *symbol) {
    uint32_t image_count = _dyld_image_count(), image, ci;
    for (image = 0; image < image_count; image++) {
        const char *name = _dyld_get_image_name(image);
        const struct mach_header_64 *header;
        const struct segment_command_64 *linkedit = NULL;
        uint32_t export_off = 0, export_size = 0;
        const uint8_t *cmd, *trie;
        if (!name || !strstr(name, image_name)) continue;
        header = (const struct mach_header_64 *)_dyld_get_image_header(image);
        if (!header || header->magic != MH_MAGIC_64) continue;
        cmd = (const uint8_t *)(header + 1);
        for (ci = 0; ci < header->ncmds; ci++) {
            const struct load_command *load = (const struct load_command *)cmd;
            if (load->cmd == LC_SEGMENT_64) {
                const struct segment_command_64 *seg = (const struct segment_command_64 *)cmd;
                if (strcmp(seg->segname, "__LINKEDIT") == 0) linkedit = seg;
            } else if (load->cmd == LC_DYLD_EXPORTS_TRIE) {
                const struct linkedit_data_command *info = (const struct linkedit_data_command *)cmd;
                export_off = info->dataoff; export_size = info->datasize;
            } else if ((load->cmd == LC_DYLD_INFO_ONLY || load->cmd == LC_DYLD_INFO) && export_off == 0) {
                const struct dyld_info_command *info = (const struct dyld_info_command *)cmd;
                export_off = info->export_off; export_size = info->export_size;
            }
            cmd += load->cmdsize;
        }
        if (!linkedit || !export_off || !export_size) return NULL;
        trie = (const uint8_t *)((uintptr_t)linkedit->vmaddr + (uintptr_t)_dyld_get_image_vmaddr_slide(image) + export_off - linkedit->fileoff);
        return walk_trie(trie, trie, trie + export_size, symbol, (uintptr_t)header);
    }
    return NULL;
}

static void *sign_function(void *raw) {
#if __has_feature(ptrauth_calls)
    return raw ? ptrauth_sign_unauthenticated(raw, ptrauth_key_function_pointer, 0) : NULL;
#else
    return raw;
#endif
}

typedef int (*spawn_fn)(pid_t *, const char *, const posix_spawn_file_actions_t *, const posix_spawnattr_t *, char *const[], char *const[]);
static pid_t (*real_fork)(void);
static pid_t (*real_vfork)(void);
static spawn_fn real_posix_spawn, real_posix_spawnp;
static int (*real_execve)(const char *, char *const[], char *const[]);
static int (*real_execvp)(const char *, char *const[]);

static void resolve_libc(void) __attribute__((constructor));
static void resolve_libc(void) {
    real_fork = (pid_t (*)(void))sign_function(find_export("libsystem_c.dylib", "_fork"));
    real_vfork = (pid_t (*)(void))sign_function(find_export("libsystem_c.dylib", "_vfork"));
    real_posix_spawn = (spawn_fn)sign_function(find_export("libsystem_kernel.dylib", "_posix_spawn"));
    real_posix_spawnp = (spawn_fn)sign_function(find_export("libsystem_c.dylib", "_posix_spawnp"));
    real_execve = (int (*)(const char *, char *const[], char *const[]))sign_function(find_export("libsystem_kernel.dylib", "_execve"));
    real_execvp = (int (*)(const char *, char *const[]))sign_function(find_export("libsystem_c.dylib", "_execvp"));
}

static pid_t track_fork(void) { pid_t p = real_fork ? real_fork() : (pid_t)-1; if (p > 0) record_pid(p); return p; }
DYLD_INTERPOSE(track_fork, fork);
static pid_t track_vfork(void) { pid_t p = real_vfork ? real_vfork() : (pid_t)-1; if (p > 0) record_pid(p); return p; }
DYLD_INTERPOSE(track_vfork, vfork);

static int spawn_recorded(spawn_fn impl, pid_t *pid, const char *path, const posix_spawn_file_actions_t *fa,
    const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    const char *direct, *shell; char extra[128], *storage[SERVE_E2E_MAX_ARGV], **rewritten;
    pid_t child = 0, *out = pid ? pid : &child; int rc;
    if (!impl || !path) { errno = ENOSYS; return -1; }
    if ((direct = replacement_shell(path)) != NULL) rc = impl(out, direct, fa, attrp, argv, envp);
    else {
        shell = shebang_shell(path, extra, sizeof extra);
        rewritten = shell ? shell_argv(shell, extra, path, argv, storage) : NULL;
        rc = rewritten ? impl(out, shell, fa, attrp, rewritten, envp) : impl(out, path, fa, attrp, argv, envp);
    }
    if (rc == 0) record_pid(*out);
    return rc;
}

static int track_posix_spawn(pid_t *pid, const char *path, const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    return spawn_recorded(real_posix_spawn, pid, path, fa, attrp, argv, envp);
}
DYLD_INTERPOSE(track_posix_spawn, posix_spawn);

static int track_posix_spawnp(pid_t *pid, const char *file, const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *attrp, char *const argv[], char *const envp[]) {
    char resolved[1024];
    if (file && !strchr(file, '/') && resolve_on_path(file, resolved, sizeof resolved) == 0)
        return spawn_recorded(real_posix_spawn, pid, resolved, fa, attrp, argv, envp);
    return spawn_recorded(real_posix_spawnp, pid, file, fa, attrp, argv, envp);
}
DYLD_INTERPOSE(track_posix_spawnp, posix_spawnp);

static int exec_recorded(const char *path, char *const argv[], char *const envp[]) {
    const char *direct, *shell; char extra[128], *storage[SERVE_E2E_MAX_ARGV], **rewritten;
    if (!real_execve || !path) { errno = ENOSYS; return -1; }
    if ((direct = replacement_shell(path)) != NULL) return real_execve(direct, argv, envp);
    shell = shebang_shell(path, extra, sizeof extra);
    rewritten = shell ? shell_argv(shell, extra, path, argv, storage) : NULL;
    return rewritten ? real_execve(shell, rewritten, envp) : real_execve(path, argv, envp);
}

static int track_execve(const char *path, char *const argv[], char *const envp[]) { return exec_recorded(path, argv, envp); }
DYLD_INTERPOSE(track_execve, execve);

static int track_execvp(const char *file, char *const argv[]) {
    char resolved[1024];
    if (file && resolve_on_path(file, resolved, sizeof resolved) == 0) return exec_recorded(resolved, argv, environ);
    if (!real_execvp) { errno = ENOSYS; return -1; }
    return real_execvp(file, argv);
}
DYLD_INTERPOSE(track_execvp, execvp);
"""


def enable_subreaper() -> None:
    if platform.system() != "Linux":
        return
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl PR_SET_CHILD_SUBREAPER failed")


def compile_interposer(work_dir: str) -> str:
    source, library = os.path.join(work_dir, "track.c"), os.path.join(work_dir, "track.dylib")
    with open(source, "w", encoding="utf-8") as handle:
        handle.write(C_SOURCE)
    attempts = ([["cc", "-arch", "arm64", "-arch", "arm64e", "-dynamiclib", "-o", library, source]] if platform.machine() == "arm64" else []) + [
        ["cc", "-dynamiclib", "-o", library, source]
    ]
    last = "cc failed"
    for command in attempts:
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode == 0:
            return library
        last = (result.stderr or result.stdout or last).strip()
    raise RuntimeError(last)


def instrument_shell(work_dir: str, name: str) -> str:
    destination = os.path.join(work_dir, name)
    if os.path.exists(destination):
        return destination
    shutil.copy("/bin/bash" if name == "bash" else "/bin/sh", destination)
    os.chmod(destination, 0o755)
    for args in (["codesign", "--remove-signature", destination], ["codesign", "-s", "-", "-f", destination]):
        subprocess.check_call(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return destination


def resolve_executable(path: str) -> str:
    return (shutil.which(path) or path) if os.sep not in path else path


def platform_shell_name(path: str) -> str | None:
    candidate = resolve_executable(path)
    try:
        real = os.path.realpath(candidate)
    except OSError:
        real = candidate
    table = {"/bin/bash": "bash", "/usr/bin/bash": "bash", "/bin/sh": "sh", "/usr/bin/sh": "sh"}
    return table.get(real) or table.get(candidate)


def read_shebang(path: str) -> list[str] | None:
    try:
        with open(path, "rb") as handle:
            first = handle.readline(256)
    except OSError:
        return None
    return first[2:].decode("utf-8", "replace").strip().split() or None if first.startswith(b"#!") else None


class Tracker:
    def __init__(self, work_dir: str) -> None:
        self.work_dir, self.track_file, self.sock_path = work_dir, os.path.join(work_dir, "pids"), os.path.join(work_dir, "sock")
        self.spawned: set[int] = set()
        self.exits: dict[int, int] = {}
        self.darwin = platform.system() == "Darwin"
        self.library, self.shells = "", {}
        open(self.track_file, "a", encoding="utf-8").close()
        if self.darwin:
            self.library = compile_interposer(work_dir)
            self.shells = {"bash": instrument_shell(work_dir, "bash"), "sh": instrument_shell(work_dir, "sh")}
        else:
            enable_subreaper()

    def rewrite(self, argv: list[str]) -> list[str]:
        if not argv or not self.darwin:
            return argv
        path = resolve_executable(argv[0])
        argv = [path, *argv[1:]]
        shebang = read_shebang(path)
        if shebang:
            interp, interp_args = shebang[0], shebang[1:]
            if os.path.basename(interp) == "env" and interp_args:
                if name := platform_shell_name(interp_args[0]):
                    return [self.shells[name], *argv]
            if name := platform_shell_name(interp):
                return [self.shells[name], *interp_args, *argv]
        if name := platform_shell_name(path):
            return [self.shells[name], *argv[1:]]
        return argv

    def child_env(self, forwarded: dict[str, str]) -> dict[str, str]:
        env = dict(forwarded)
        if self.darwin:
            env.update({"DYLD_INSERT_LIBRARIES": self.library, "SERVE_E2E_TRACK_FILE": self.track_file,
                        "SERVE_E2E_SHELL_BASH": self.shells["bash"], "SERVE_E2E_SHELL_SH": self.shells["sh"]})
        return env

    def spawn(self, argv: list[str], cwd: str, forwarded: dict[str, str]) -> int:
        argv = self.rewrite(argv)
        if not argv or not argv[0]:
            raise RuntimeError("missing command")
        env = self.child_env(forwarded)
        pid = os.fork()
        if pid == 0:
            try:
                os.chdir(cwd)
                os.execvpe(argv[0], argv, env)
            except Exception:
                os._exit(127)
        self.spawned.add(pid)
        with open(self.track_file, "a", encoding="utf-8") as handle:
            handle.write(f"{pid}\n")
        return pid

    def reap(self) -> None:
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return
            if pid == 0:
                return
            self.exits[pid] = decode_status(status)

    def recorded_pids(self) -> set[int]:
        try:
            with open(self.track_file, "r", encoding="utf-8") as handle:
                return {int(line) for line in handle.read().splitlines() if line.isdigit() and int(line) > 1}
        except OSError:
            return set()

    def descendants(self, roots: set[int]) -> set[int]:
        children: dict[int, list[int]] = {}
        for pid, parent in process_parents().items():
            children.setdefault(parent, []).append(pid)
        seen: set[int] = set()
        stack = list(roots)
        while stack:
            current = stack.pop()
            for child in children.get(current, []):
                if child not in seen and child != current and child > 1:
                    seen.add(child)
                    stack.append(child)
        return seen

    def collect(self) -> list[int]:
        self.reap()
        found = self.recorded_pids() | self.descendants(set(self.spawned) | {os.getpid()}) | set(self.spawned)
        found.difference_update({os.getpid(), 1})
        return sorted(pid for pid in found if pid_alive(pid))

    def status(self, pid: int) -> dict[str, object]:
        self.reap()
        if pid in self.exits:
            return {"state": "exited", "code": self.exits[pid]}
        if pid_alive(pid):
            return {"state": "running"}
        self.reap()
        return {"state": "exited", "code": self.exits[pid]} if pid in self.exits else {"state": "missing"}


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def decode_status(status: int) -> int:
    if os.WIFEXITED(status):
        return int(os.WEXITSTATUS(status))
    return 128 + int(os.WTERMSIG(status)) if os.WIFSIGNALED(status) else 1


def process_parents() -> dict[int, int]:
    mapping: dict[int, int] = {}
    if os.path.isdir("/proc"):
        for name in os.listdir("/proc"):
            if not name.isdigit():
                continue
            try:
                with open(f"/proc/{name}/status", "r", encoding="utf-8") as handle:
                    for line in handle:
                        if line.startswith("PPid:"):
                            mapping[int(name)] = int(line.split()[1])
                            break
            except (OSError, ValueError):
                continue
        return mapping
    for line in subprocess.run(["ps", "-ax", "-o", "pid=,ppid="], capture_output=True, text=True).stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            mapping[int(parts[0])] = int(parts[1])
    return mapping


def serve(work_dir: str) -> int:
    tracker = Tracker(work_dir)
    if os.path.exists(tracker.sock_path):
        os.unlink(tracker.sock_path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(tracker.sock_path)
    os.chmod(tracker.sock_path, 0o600)
    server.listen(16)
    server.settimeout(0.2)
    with open(os.path.join(work_dir, "ready"), "w", encoding="utf-8") as handle:
        handle.write("1\n")
    signal.signal(signal.SIGCHLD, lambda _s, _f: None)
    while True:
        try:
            connection, _addr = server.accept()
        except (TimeoutError, socket.timeout, InterruptedError):
            tracker.reap()
            continue
        try:
            handle_connection(tracker, connection)
        except Exception as error:  # noqa: BLE001
            try:
                connection.sendall(json.dumps({"ok": False, "error": str(error)}).encode() + b"\n")
            except OSError:
                pass
        finally:
            connection.close()


def handle_connection(tracker: Tracker, connection: socket.socket) -> None:
    buffer = b""
    while b"\n" not in buffer:
        chunk = connection.recv(1024 * 1024)
        if not chunk:
            return
        buffer += chunk
        if len(buffer) > 8_000_000:
            raise RuntimeError("tracker request too large")
    request = json.loads(buffer.split(b"\n", 1)[0].decode())
    op = request.get("op")
    if op == "spawn":
        response = {"ok": True, "pid": tracker.spawn(list(request.get("argv") or []), str(request.get("cwd") or os.getcwd()), dict(request.get("env") or {}))}
    elif op == "collect":
        response = {"ok": True, "pids": tracker.collect()}
    elif op == "status":
        response = {"ok": True, **tracker.status(int(request["pid"]))}
    else:
        response = {"ok": False, "error": f"unknown op {op}"}
    connection.sendall((json.dumps(response) + "\n").encode())


def read_response(sock: socket.socket) -> dict[str, object]:
    buffer = b""
    while b"\n" not in buffer:
        chunk = sock.recv(1024 * 1024)
        if not chunk:
            break
        buffer += chunk
    if not buffer:
        raise RuntimeError("tracker closed the response")
    response = json.loads(buffer.split(b"\n", 1)[0].decode())
    if not response.get("ok"):
        raise RuntimeError(str(response.get("error") or "tracker request failed"))
    return response


def rpc(argv: list[str]) -> int:
    sock_path, op = argv[2], argv[3]
    if op == "spawn":
        if "--cwd" not in argv:
            raise RuntimeError("spawn requires --cwd")
        payload: dict[str, object] = {"op": "spawn", "cwd": argv[argv.index("--cwd") + 1], "argv": argv[argv.index("--") + 1 :], "env": dict(os.environ)}
    elif op == "collect":
        payload = {"op": "collect"}
    elif op == "status":
        payload = {"op": "status", "pid": int(argv[4])}
    else:
        raise RuntimeError(f"unknown rpc {op}")
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.connect(sock_path)
    client.sendall((json.dumps(payload) + "\n").encode())
    response = read_response(client)
    client.close()
    if op == "spawn":
        sys.stdout.write(str(response["pid"]))
    elif op == "collect":
        sys.stdout.write(" ".join(str(pid) for pid in response["pids"]))
    elif op == "status":
        sys.stdout.write(str(response["code"] if response.get("state") == "exited" else (response.get("state") or "missing")))
    return 0


def main() -> int:
    if len(sys.argv) >= 2 and sys.argv[1] == "--serve":
        return serve(sys.argv[2])
    if len(sys.argv) >= 4 and sys.argv[1] == "--rpc":
        return rpc(sys.argv)
    sys.stderr.write("usage: serve-e2e-tracker.py --serve DIR | --rpc SOCK spawn|collect|status\n")
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # noqa: BLE001
        sys.stderr.write(f"{error}\n")
        sys.exit(1)
