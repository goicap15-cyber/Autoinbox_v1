# Feature Specification: Phone Number Extraction Expansion

**Feature Branch**: `061-phone-capture-expansion`  
**Created**: 2026-12-03  
**Status**: Approved  

## Goal
Expand `desktop/backend/utils/vietnamPhone.js` to capture significantly more real customer phone numbers (multi-group separators, `/`/`_`/`,`/`–` separators, `+84(0)xxx` / `840xxx`, `O`-as-zero & fullwidth digits, `00CC...` & `(+CC)` international numbers, context-guarded 9-digit VN numbers, Vietnamese spoken digit words, and light obfuscation `*`/`x`/newline) while maintaining zero false positives and 100% compatibility with existing tests.
