#include <stdio.h>
#include <stdlib.h>

#define PROBE __attribute__((noinline, noclone))
#ifndef PV2_FIRMWARE
#define PV2_FIRMWARE 0
#endif

/*
 * Second-generation controller library.
 *
 * The probe symbols are the names the new library actually emits; the
 * vocabulary fixture (pv2-vocab.json) binds them to the same physical stages
 * and stations as the legacy controller. In addition the mixed lane prints
 * "optical", which is a homograph of the legacy optical-lane output label but
 * names a different physical station under pv2-vocab.
 */
static volatile unsigned observations;
PROBE void scan_cycle_open(void) { observations += 1; }
PROBE void scan_confirmed(void) { observations += 2; }
PROBE void scan_doubtful(void) { observations += 3; }
PROBE void cell_feed(void) { observations += 5; }
PROBE void glass_feed(void) { observations += 7; }
PROBE void blend_feed(void) { observations += 11; }
PROBE void hold_pen(void) { observations += 13; }
PROBE void route_locked(void) { observations += 17; }
PROBE void scan_cycle_close(void) { observations += 19; }

static void emit(const char *label) { puts(label); }

int main(int argc, char **argv) {
    if (argc != 5) return 64;
    const long grams = strtol(argv[1], NULL, 10);
    const long voltage = strtol(argv[2], NULL, 10);
    const long reflectance = strtol(argv[3], NULL, 10);
    const long readable = strtol(argv[4], NULL, 10);
    scan_cycle_open();
    if (!readable || grams < 200) {
        scan_doubtful();
        hold_pen();
        emit("recheck");
    } else {
        scan_confirmed();
        if (voltage >= 1500) {
            cell_feed();
            emit("accumulator");
        } else if (reflectance >= 650) {
            if (PV2_FIRMWARE == 2) {
                /* Evidence conflict: the glass station is physically entered
                 * (glass_feed probe) but the mixed label is emitted. Both
                 * facts come from one capture and cannot both be true. */
                glass_feed();
                emit("optical");
            } else {
                glass_feed();
                emit("photovoltaic");
            }
        } else if (PV2_FIRMWARE == 1) {
            /* Real diversion: a load that belongs in the mixed lane is
             * sent to the glass station after the library change. The
             * probe and the label consistently describe glass, but the
             * station is the wrong physical one for this reading. */
            glass_feed();
            emit("photovoltaic");
        } else {
            blend_feed();
            /* Homograph: same literal as the legacy optical label, but the
             * pv2 vocabulary resolves it to the mixed station. */
            emit("optical");
        }
    }
    route_locked();
    scan_cycle_close();
    return 0;
}
