// Called on a workload boundary. The runner uses these markers to export only that interval.
task automatic capture;
    $display("VCD_WINDOW_START_NS %0.3f", $realtime);
    $dumpfile("power.vcd");
    $dumpvars(0, dut);
endtask
task automatic stop_capture;
    $display("VCD_WINDOW_END_NS %0.3f", $realtime);
    $dumpoff;
endtask

