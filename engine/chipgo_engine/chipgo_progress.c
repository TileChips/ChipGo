#define _POSIX_C_SOURCE 200809L
#include <vpi_user.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static vpiHandle scenario, outputs, checks;
static time_t last_sample = -1;

static int counter(vpiHandle handle) {
    s_vpi_value value = {.format = vpiVectorVal};
    if (!handle) return -1;
    vpi_get_value(handle, &value);
    return value.value.vector && !value.value.vector[0].bval ? value.value.vector[0].aval : -1;
}

static void sample(void) {
    s_vpi_time tick = {.type = vpiSimTime};
    vpi_get_time(NULL, &tick);
    FILE *file = fopen("/out/simulator-progress.tmp", "w");
    if (!file) return;
    uint64_t ticks = ((uint64_t)tick.high << 32) | tick.low;
    fprintf(file, "{\"ticks\":%" PRIu64 ",\"precision\":%d,\"scenario\":%d,\"outputs\":%d,\"checks\":%d}\n",
            ticks, vpi_get(vpiTimePrecision, NULL), counter(scenario), counter(outputs), counter(checks));
    if (fclose(file) == 0) rename("/out/simulator-progress.tmp", "/out/simulator-progress.json");
}

static PLI_INT32 arm_next_time(p_cb_data unused);

static PLI_INT32 next_time(p_cb_data unused) {
    (void)unused;
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) == 0 && now.tv_sec - last_sample >= 5) {
        sample();
        last_sample = now.tv_sec;
    }
    // Icarus drains the cbNextSimTime queue at the current tick. Register
    // the next observation after this tick's read-only phase begins.
    s_vpi_time time = {.type = vpiSimTime};
    s_cb_data callback = {.reason = cbReadOnlySynch, .cb_rtn = arm_next_time, .time = &time};
    vpi_free_object(vpi_register_cb(&callback));
    return 0;
}

static PLI_INT32 arm_next_time(p_cb_data unused) {
    (void)unused;
    s_vpi_time time = {.type = vpiSimTime};
    s_cb_data callback = {.reason = cbNextSimTime, .cb_rtn = next_time, .time = &time};
    vpi_free_object(vpi_register_cb(&callback));
    return 0;
}

static PLI_INT32 finish(p_cb_data unused) {
    (void)unused;
    sample();
    return 0;
}

static vpiHandle probe(const char *key) {
    const char *name = getenv(key);
    return name && *name ? vpi_handle_by_name((PLI_BYTE8 *)name, NULL) : NULL;
}

static PLI_INT32 start(p_cb_data unused) {
    (void)unused;
    scenario = probe("CHIPGO_OBSERVE_SCENARIO");
    outputs = probe("CHIPGO_OBSERVE_OUTPUTS");
    checks = probe("CHIPGO_OBSERVE_CHECKS");
    arm_next_time(NULL);
    s_cb_data end = {.reason = cbEndOfSimulation, .cb_rtn = finish};
    vpi_free_object(vpi_register_cb(&end));
    return 0;
}

static void register_observer(void) {
    s_cb_data callback = {.reason = cbStartOfSimulation, .cb_rtn = start};
    vpi_free_object(vpi_register_cb(&callback));
}

void (*vlog_startup_routines[])(void) = {register_observer, NULL};
