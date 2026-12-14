const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const logger = require('../utils/logger');

class ImageService {
  constructor() {
    // Path to the backend's public/uploads directory for production
    this.imageDir = path.join(__dirname, '../../public/uploads');
    this.baseUrl = '/uploads'; // URL path for accessing images from backend
  }

  async ensureImageDirectory() {
    try {
      await fs.access(this.imageDir);
    } catch (error) {
      // Directory doesn't exist, create it
      await fs.mkdir(this.imageDir, { recursive: true });
      logger.info(`Created image directory: ${this.imageDir}`);
    }
  }

  async saveBase64Image(base64Data, _originalName = null) {
    try {
      await this.ensureImageDirectory();

      // Validate input
      if (!base64Data || typeof base64Data !== 'string') {
        throw new Error('Invalid base64 data provided');
      }

      logger.info(`Attempting to save image. Data preview: ${base64Data.substring(0, 50)}...`);

      // Validate base64 data URI MIME type (allow only safe raster images; block SVG/HTML)
      const extension = this.getExtensionFromBase64(base64Data);
      if (!extension) {
        throw new Error('Unsupported base64 image MIME type (only JPEG, PNG, GIF, and WebP allowed)');
      }

      // Remove data URL prefix if present (data:image/jpeg;base64,...)
      let base64String = base64Data;
      if (base64Data.includes('base64,')) {
        base64String = base64Data.split('base64,')[1];
      }
      
      // Validate base64 string
      if (!base64String || base64String.length < 100) {
        throw new Error(`Invalid base64 string after processing. Length: ${base64String?.length || 0}`);
      }

      // Generate unique filename
      const timestamp = Date.now();
      const random = crypto.randomBytes(4).toString('hex');
      const filename = `product_${timestamp}_${random}.${extension}`;
      
      const filePath = path.join(this.imageDir, filename);
      
      // Convert base64 to buffer and save
      const buffer = Buffer.from(base64String, 'base64');
      
      // Validate buffer
      if (buffer.length < 100) {
        throw new Error(`Buffer too small (${buffer.length} bytes). Image data may be corrupted.`);
      }
      
      logger.info(`Saving image buffer of ${buffer.length} bytes to: ${filePath}`);
      await fs.writeFile(filePath, buffer);
      
      // Verify file was created
      const stats = await fs.stat(filePath);
      logger.info(`Image saved successfully: ${filename} (${stats.size} bytes)`);
      
      // Return the URL path that the frontend can use
      return `${this.baseUrl}/${filename}`;
    } catch (error) {
      logger.error('Error saving base64 image:', error);
      logger.error('Base64 data length:', base64Data?.length || 0);
      throw new Error(`Failed to save image: ${error.message}`);
    }
  }

  async saveUploadedFile(file) {
    try {
      await this.ensureImageDirectory();

      // Derive file extension strictly from verified MIME type (never trust client filename extension)
      const mimeToExt = {
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/png': '.png',
        'image/webp': '.webp',
        'image/gif': '.gif'
      };
      const extension = mimeToExt[String(file.mimetype || '').toLowerCase()];
      if (!extension) {
        throw new Error('Unsupported image MIME type');
      }

      // Generate unique filename
      const timestamp = Date.now();
      const random = crypto.randomBytes(4).toString('hex');
      const filename = `product_${timestamp}_${random}${extension}`;
      
      const filePath = path.join(this.imageDir, filename);
      
      // Move uploaded file to images directory
      await fs.writeFile(filePath, file.buffer);
      
      logger.info(`Uploaded image saved: ${filename}`);
      
      // Return the URL path that the frontend can use
      return `${this.baseUrl}/${filename}`;
    } catch (error) {
      logger.error('Error saving uploaded file:', error);
      throw new Error('Failed to save uploaded image');
    }
  }

  async deleteImage(imageUrl) {
    try {
      // Extract filename and strictly validate against path traversal
      const filename = path.basename(String(imageUrl || ''));
      if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename) || filename.includes('..')) {
        throw new Error('Invalid image filename');
      }

      const resolvedBase = path.resolve(this.imageDir);
      const filePath = path.resolve(this.imageDir, filename);
      if (!filePath.startsWith(resolvedBase + path.sep)) {
        throw new Error('Invalid image path');
      }
      
      // Check if file exists before deleting
      try {
        await fs.access(filePath);
        await fs.unlink(filePath);
        logger.info(`Image deleted: ${filename}`);
        return true;
      } catch (error) {
        logger.warn(`Image file not found: ${filename}`);
        throw new Error('Image file not found');
      }
    } catch (error) {
      if (error.message === 'Image file not found' || error.message === 'Invalid image filename' || error.message === 'Invalid image path') {
        throw error;
      }
      logger.error('Error deleting image:', error);
      throw new Error('Failed to delete image');
    }
  }

  getExtensionFromBase64(base64String) {
    const matches = String(base64String || '').match(/^data:image\/([a-z0-9.+-]+);base64,/i);
    if (!matches || !matches[1]) {
      return null;
    }
    const mimeType = matches[1].toLowerCase();
    switch (mimeType) {
      case 'jpeg':
      case 'jpg':
        return 'jpg';
      case 'png':
        return 'png';
      case 'gif':
        return 'gif';
      case 'webp':
        return 'webp';
      default:
        return null;
    }
  }

  isValidImageUrl(url) {
    return url && (url.startsWith('/uploads/') || url.startsWith('/images/') || url.startsWith('http'));
  }

  isBase64Image(data) {
    return data && data.startsWith('data:image/');
  }
}

module.exports = new ImageService();