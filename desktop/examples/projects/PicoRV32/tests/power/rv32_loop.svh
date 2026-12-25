// Count 32 iterations, store the signature to byte address 0x100, then park.
function automatic [31:0] instruction(input [31:0] offset);
    case (offset)
        0:  instruction = 32'h00000093; // addi x1,x0,0
        4:  instruction = 32'h02000113; // addi x2,x0,32
        8:  instruction = 32'h00108093; // addi x1,x1,1
        12: instruction = 32'hfe209ee3; // bne x1,x2,-4
        16: instruction = 32'h10102023; // sw x1,256(x0)
        default: instruction = 32'h0000006f;
    endcase
endfunction

