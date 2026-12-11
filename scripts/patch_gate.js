const fs = require('fs');
const path = 'C:/Users/Bhao/Desktop/My-ERP-System/public/modules/controllers/gateController.js';
let content = fs.readFileSync(path, 'utf8');
const old = "        alert(`Gate entry accepted and stock updated successfully!${response.invoice ? `\\n\\nAuto invoice ${response.invoice.id} (PKR ${response.invoice.amount}) sent to Finance & Accounts for payment.` : ''}`);";
const newStr = "        alert(`Gate entry accepted and stock updated successfully!${response.invoice ? `\\n\\nAuto invoice ${response.invoice.id} (PKR ${response.invoice.amount}) sent to Finance & Accounts for payment.` : ''}`);\n        window.showToast?.('Gate Accepted', 'Gate pass accepted and stock updated.', 'success');";
if (content.includes(old)) {
  content = content.replace(old, newStr);
  fs.writeFileSync(path, content);
  console.log('Replaced successfully');
} else {
  console.log('Old string not found');
  const lines = content.split('\n');
  for(let i=350; i<356; i++) {
    console.log(i+1, JSON.stringify(lines[i]));
  }
}
