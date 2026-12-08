/**
 * Backend Module
 * 
 * This module initializes all backend services, controllers, and database connections.
 * Import this in main.ts to set up the backend infrastructure.
 */

import { getDatabaseConnection } from './database/database.connection';
import { DatabaseController } from './controllers/database.controller';
import { ExampleController } from './controllers/example.controller';
import { AuthController } from './controllers/auth.controller';
import { MedicineController } from './controllers/medicine.controller';
import { SupplierController } from './controllers/supplier.controller';
import { PurchaseController } from './controllers/purchase.controller';
import { PaymentController } from './controllers/payment.controller';
import { CustomerController } from './controllers/customer.controller';
import { SaleReturnController } from './controllers/sale-return.controller';
import { LicenseController } from './controllers/license.controller';
import { SuperAdminController } from './controllers/super-admin.controller';
import { BackupController } from './controllers/backup.controller';

export class Backend {
  private databaseController!: DatabaseController;
  private exampleController!: ExampleController;
  private authController!: AuthController;
  private medicineController!: MedicineController;
  private supplierController!: SupplierController;
  private purchaseController!: PurchaseController;
  private paymentController!: PaymentController;
  private customerController!: CustomerController;
  private saleReturnController!: SaleReturnController;
  private licenseController!: LicenseController;
  private superAdminController!: SuperAdminController;
  private backupController?: BackupController;

  /**
   * Initialize backend services and controllers
   */
  public async initialize(): Promise<void> {
    try {
      // Connect to database
      const dbConnection = getDatabaseConnection();
      await dbConnection.connect();

      // Small delay to ensure database is fully ready
      await new Promise(resolve => setTimeout(resolve, 100));

      // Initialize controllers (they register their own IPC handlers)
      this.databaseController = new DatabaseController();
      this.exampleController = new ExampleController();
      this.authController = new AuthController();
      this.medicineController = new MedicineController();
      this.supplierController = new SupplierController();
      this.purchaseController = new PurchaseController();
      this.paymentController = new PaymentController();
      this.customerController = new CustomerController();
      this.saleReturnController = new SaleReturnController();
      this.licenseController = new LicenseController();
      this.superAdminController = new SuperAdminController();

      await this.initializeTables();

      // Register any additional custom handlers
      this.databaseController.registerCustomHandlers();

      // Dated database copies, automatic on a schedule (Settings → Backup)
      this.backupController = new BackupController();

      console.log('Backend initialized successfully');
    } catch (error) {
      console.error('Backend initialization error: ', error);
      throw error;
    }
  }

  /**
   * Create missing tables/columns for every feature. Runs at startup, and again after a database
   * import: an older imported file lacks tables added since (e.g. app_settings), and without this
   * they would only appear after an app restart.
   */
  public async initializeTables(): Promise<void> {
    if (!this.authController) return; // backend not started yet; startup runs this itself
    // Initialize all tables SEQUENTIALLY to avoid SQLite concurrency issues
    console.log('Initializing database tables...');
    
    // Core tables MUST come first
    await this.authController.initializeTables();
    await this.superAdminController.initializeTables();
    await this.licenseController.initializeTables();
    
    // Feature tables
    await this.medicineController.initializeTables();
    await this.supplierController.initializeTables();
    await this.customerController.initializeTables();
    await this.purchaseController.initializeTables();
    await this.paymentController.initializeTables();
    await this.saleReturnController.initializeTables();
  }

  /**
   * Cleanup backend resources
   */
  public async cleanup(): Promise<void> {
    try {
      this.backupController?.stop();
      const dbConnection = getDatabaseConnection();
      await dbConnection.close();
      console.log('Backend cleanup completed');
    } catch (error) {
      console.error('Backend cleanup error: ', error);
    }
  }
}

// Export singleton instance
let backendInstance: Backend | null = null;

export const getBackend = (): Backend => {
  if (!backendInstance) {
    backendInstance = new Backend();
  }
  return backendInstance;
};

export default Backend;