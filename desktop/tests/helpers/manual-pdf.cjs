// One small, valid PDF with a selectable ASCII text layer.
module.exports=function fixturePdf({textLayer=true}={}){
  const stream='0.25 0.6 0.35 rg 10 10 35 20 re f'+(textLayer?'\n0 g BT /F1 10 Tf 12 60 Td (ChipGO PDF capture window) Tj ET':'');
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream',
  ];
  let pdf='%PDF-1.4\n';
  const offsets=[0];
  for(const [index,object] of objects.entries()){
    offsets.push(pdf.length);
    pdf+=(index+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  const start=pdf.length;
  pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('');
  return Buffer.from(pdf+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n').toString('base64');
};
