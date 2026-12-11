/**
 * CORN PROCUREMENT TOKEN (Matco Starch Division - Weighbridge Workflow).
 *
 * One token = one incoming corn truck. The full lifecycle:
 *
 *   1. Sample Man logs the truck + 3kg Sample 1     -> Sample1_Pending_Lab
 *   2. Lab (rehan) tests Sample 1
 *        - Approve (moisture/mold/heated/broken OK) -> Passed_For_Gross_Weight
 *        - Reject                                   -> Initial_Rejected (gate out)
 *   3. Weighbridge (ahmad) records GROSS weight     -> Pending_Warehouse_Allocation
 *   4. Warehouse (bilal) allocates a spot + starts  -> Unloading_In_Progress
 *        (Silo 1 | Silo 2 | Platform | Stacks + stack #)
 *   5. Sample Man can HOLD during unloading         -> HOLD_PENDING_LAB
 *        Lab (rehan / nadeem.tahir ONLY) resolves:
 *          - Approve & Continue                    -> Unloading_In_Progress
 *          - Reject & Stop                         -> Partial_Rejected_To_Tare
 *   6. Unloading finished (or partial rejected)     -> Ready_For_Tare_Weight
 *   7. Weighbridge (ahmad) records TARE weight
 *        netWeight = grossWeight - tareWeight, auto Finance payment voucher
 *   8. Gate Out                                     -> Completed_Gate_Out
 */
const mongoose = require('mongoose');

const UNLOADING_SPOTS = ['Silo 1', 'Silo 2', 'Platform', 'Stacks'];

/**
 * Bulk raw material / boiler fuel categories logged by the GATEKEEPER at the
 * gate (fast token entry). A token created here waits in
 * 'Awaiting_Sample_Collection' until the Sample Man logs the 3kg sample.
 */
const MATERIAL_CATEGORIES = [
    'Corn (Raw Material)',
    'Patay / Husk (Boiler Fuel)',
    'Corn Shells (Boiler Fuel)'
];

const CORN_STATUSES = [
    'Awaiting_Sample_Collection',   // gate created the token; sample man must log the 3kg sample
    'Sample1_Pending_Lab',
    'Initial_Rejected',
    'Passed_For_Gross_Weight',
    'Pending_Warehouse_Allocation',
    'Unloading_In_Progress',
    'HOLD_PENDING_LAB',
    'Partial_Rejected_To_Tare',
    'Ready_For_Tare_Weight',
    'Completed_Gate_Out'
];

const cornTokenSchema = new mongoose.Schema({
    // Sample Man logs the truck + 3kg Sample 1     -> Sample1_Pending_Lab
    //   (NEW: the Gatekeeper can pre-log bulk Corn / Patay-Husk / Corn Shells
    //    arrivals -> 'Awaiting_Sample_Collection' until the Sample Man logs
    //    the 3kg sample and the token enters the Lab queue)
    tokenNumber: { type: String, required: true, unique: true, trim: true },   // TKN-1001 | TKN-2026-001
    materialCategory: {
        type: String,
        enum: MATERIAL_CATEGORIES,
        default: 'Corn (Raw Material)',
        index: true
    },
    vehicleNumber: { type: String, required: true, trim: true, maxLength: 40 },
    supplierName: { type: String, required: true, trim: true, maxLength: 120 },
    driverName: { type: String, default: '', maxLength: 120 },
    driverPhone: { type: String, default: '', maxLength: 40 },
    notes: { type: String, default: '', maxLength: 400 },
    // WHO took the 3kg sample from the 'Awaiting_Sample_Collection' queue.
    sampleCollectedBy: { type: String, default: '', trim: true, maxLength: 60 },
    sampleCollectedAt: { type: Date, default: null },
    // MULTI-SAMPLER ACCOUNTABILITY: multiple sample men work across shifts,
    // so every handover is stamped with the exact user + time.
    sample1CollectedBy: { type: String, default: '', trim: true, maxLength: 60 },
    sample1CollectedAt: { type: Date, default: null },
    sample2CollectedBy: { type: String, default: '', trim: true, maxLength: 60 },
    sample2CollectedAt: { type: Date, default: null },
    // STOP / HOLD TRANSPARENCY (mirrors of sample2Hold, kept top-level for
    // the live vehicle tracking board): WHY the truck was stopped and WHO
    // stopped it, e.g. 'High Moisture 17.5%' / 'rehan (Lab)'.
    holdReason: { type: String, default: '', maxLength: 400 },
    heldBy: { type: String, default: '', trim: true, maxLength: 120 },

    // Sample1_Pending_Lab | Initial_Rejected | Passed_For_Gross_Weight |
    // Pending_Warehouse_Allocation | Unloading_In_Progress | HOLD_PENDING_LAB |
    // Partial_Rejected_To_Tare | Ready_For_Tare_Weight | Completed_Gate_Out
    status: { type: String, enum: CORN_STATUSES, default: 'Sample1_Pending_Lab', index: true },

    // Step B - Lab's Sample 1 test results (3kg sample taken at the gate).
    sample1Lab: {
        moisture: { type: Number, default: null, min: 0, max: 100 },   // %
        mold: { type: Number, default: null, min: 0, max: 100 },       // %
        heated: { type: Boolean, default: null },                       // heated kernels present?
        broken: { type: Number, default: null, min: 0, max: 100 },     // %
        testedBy: { type: String, default: '' },
        testedAt: { type: Date, default: null },
        result: { type: String, default: '', enum: ['', 'Passed', 'Rejected'] },
        // WHO approved/rejected this token (lab_requisition assistant OR
        // lab_head override), exactly as the user requested.
        approvedBy: { type: String, default: '' },
        approvedByRole: { type: String, default: '', enum: ['', 'lab_requisition', 'lab_head'] }
    },

    // Step C - Weighbridge weights (kg).
    weights: {
        grossWeight: { type: Number, default: null, min: 0 },
        grossWeightBy: { type: String, default: '' },
        grossWeightAt: { type: Date, default: null },
        tareWeight: { type: Number, default: null, min: 0 },
        tareWeightBy: { type: String, default: '' },
        tareWeightAt: { type: Date, default: null },
        netWeight: { type: Number, default: null, min: 0 },
        // Moisture deduction engine (effective moisture = Sample 2 if tested,
        // otherwise Sample 1): deductionKg = net * (excess * 0.012).
        moisturePct: { type: Number, default: null, min: 0, max: 100 },
        moistureDeductionWeight: { type: Number, default: null, min: 0 },
        finalPayableWeight: { type: Number, default: null, min: 0 }
    },

    // Step D - Warehouse allocation (where the truck unloads).
    warehouseAllocation: {
        location: { type: String, default: '', enum: ['', ...UNLOADING_SPOTS] },
        stackNumber: { type: String, default: '', trim: true },
        // Exact storage unit written to ('Silo 1' | 'Stack-01' | ...) - the
        // stock commit at tare time targets this unit.
        storageUnit: { type: String, default: '', trim: true },
        allocatedBy: { type: String, default: '' },
        allocatedAt: { type: Date, default: null }
    },

    // Step E/F - Sample 2 hold system (STOP unloading mid-stream).
    sample2Hold: {
        isHeld: { type: Boolean, default: false },
        holdReason: { type: String, default: '', maxLength: 400 },
        moisture: { type: Number, default: null, min: 0, max: 100 },  // Sample 2 moisture % (Lab, at resolution)
        heldBy: { type: String, default: '' },
        heldAt: { type: Date, default: null },
        resolvedBy: { type: String, default: '' },
        resolvedAt: { type: Date, default: null },
        resolution: { type: String, default: '', enum: ['', 'Approved_Continue', 'Rejected_Stop'] },
        // WHO approved/cleared the hold (lab_requisition assistant OR lab_head
        // override), recorded the same way as the Sample 1 decision.
        approvedBy: { type: String, default: '' },
        approvedByRole: { type: String, default: '', enum: ['', 'lab_requisition', 'lab_head'] }
    },

    // Step C - Finance payment voucher issued at tare time.
    voucherId: { type: String, default: '' },
    // 3-WAY MATCH settlement: 'Pending' until Finance approves & disburses.
    paymentStatus: { type: String, enum: ['Pending', 'Paid'], default: 'Pending', index: true },
    paidAmount: { type: Number, default: 0, min: 0 },
    paidBy: { type: String, default: '' },
    paidAt: { type: Date, default: null },
    expenseId: { type: String, default: '' },
    // Auto-generated batch/lot id (LOT-2026-001) created when tare is recorded.
    lotId: { type: String, default: '', index: true },
    gateOutBy: { type: String, default: '' },
    gateOutAt: { type: Date, default: null },

    company: { type: String, default: null, index: true }
}, { timestamps: true });

cornTokenSchema.index({ status: 1, createdAt: -1 });

const CornToken = mongoose.models.CornToken || mongoose.model('CornToken', cornTokenSchema);
CornToken.UNLOADING_SPOTS = UNLOADING_SPOTS;
CornToken.STATUSES = CORN_STATUSES;
CornToken.MATERIAL_CATEGORIES = MATERIAL_CATEGORIES;
// Moisture deduction engine configuration.
CornToken.MOISTURE_LIMITS = {
    STANDARD: 14.0,   // % - accepted moisture limit (no deduction at or below)
    MAX_REJECT: 18.0, // % - above this, mandatory rejection
    RATE: 0.012       // 1.2% weight deduction per 1% moisture above STANDARD
};

module.exports = CornToken;
