const roiService = require('../src/services/ROIService');

async function triggerROI() {
  try {
    console.log('Triggering manual ROI distribution...');
    const result = await roiService.runDailyROI();
    console.log('ROI Result:', result);
  } catch (error) {
    console.error('Error:', error);
  }
}

triggerROI();