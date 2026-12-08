#include <libgen.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    char exe_path[4096];
    uint32_t size = sizeof(exe_path);
    if (_NSGetExecutablePath(exe_path, &size) != 0) {
        return 1;
    }

    char *macos_dir = dirname(exe_path);
    char contents_dir[4096];
    snprintf(contents_dir, sizeof(contents_dir), "%s/..", macos_dir);

    char cmd[8192];
    snprintf(
        cmd,
        sizeof(cmd),
        "PORT=\"${PORT:-8790}\"; URL=\"http://127.0.0.1:${PORT}\"; "
        "if curl -fsS --max-time 1 \"${URL}/\" >/dev/null 2>&1; then open \"${URL}\"; exit 0; fi; "
        "nohup \"%s/Resources/runtime/node\" \"%s/Resources/app/src/server.mjs\" >/tmp/aienvcheck.log 2>&1 </dev/null & "
        "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do "
        "  if curl -fsS --max-time 1 \"${URL}/\" >/dev/null 2>&1; then break; fi; "
        "  sleep 0.2; "
        "done; "
        "open \"${URL}\"",
        contents_dir,
        contents_dir
    );

    return system(cmd);
}
