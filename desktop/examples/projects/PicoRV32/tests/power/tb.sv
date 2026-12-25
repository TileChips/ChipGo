`timescale 1ns/1ps
module tb;
    `include "capture.svh"
    reg clk = 0;
    always #(`PERIOD_NS/2.0) clk = ~clk;
    initial begin repeat (10000) @(posedge clk); $fatal(1, "Workload timeout"); end
`include "rv32_loop.svh"
    reg rst_n = 0;
    wire valid, trap;
    wire [31:0] addr, data;
    wire [3:0] mask;
    picorv32 dut(.clk(clk), .resetn(rst_n), .mem_valid(valid), .mem_ready(valid),
        .mem_addr(addr), .mem_rdata(instruction(addr)), .mem_wdata(data), .mem_wstrb(mask),
        .irq(0), .pcpi_ready(1'b0), .pcpi_wait(1'b0), .pcpi_wr(1'b0), .pcpi_rd(0), .trap(trap));
    initial begin
        repeat (4) @(negedge clk);
        rst_n = 1; capture;
        do @(posedge clk); while (!(valid && |mask) && !trap);
        if (trap !== 0 || addr !== 256 || data !== 32 || mask !== 4'hf) $fatal(1,"RV32 signature");
        $display("WORKLOAD_PASS"); $finish;
    end
endmodule

