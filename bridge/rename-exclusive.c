// Node's fs.rename always replaces an existing destination. Use the kernel's
// no-replace operation on the two directory descriptors inherited from Node.
#define _GNU_SOURCE
#include <errno.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static int entry(const char *s) {
    return *s && !strchr(s, '/') && strcmp(s, ".") && strcmp(s, "..");
}

int main(int argc, char **argv) {
    if (argc != 3 || !entry(argv[1]) || !entry(argv[2])) return EINVAL;
    const unsigned int no_replace = 1; // RENAME_NOREPLACE
    return syscall(SYS_renameat2, 3, argv[1], 4, argv[2], no_replace) == 0 ? 0 : errno;
}
